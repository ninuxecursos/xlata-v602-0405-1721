import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

// Models that support vision (multimodal)
const VISION_MODELS = new Set([
  // Google Gemini direct
  'gemini-2.0-flash',
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-2.5-flash-lite',
  // Lovable Cloud
  'google/gemini-3-flash-preview',
  'google/gemini-2.5-flash',
  'google/gemini-2.5-pro',
]);

const SYSTEM_PROMPT = `Você é um especialista em identificação de produtos para um e-commerce brasileiro.
Analise a imagem do produto e retorne dados estruturados em português:
- name: título profissional, claro e SEO-friendly (máx 80 chars)
- category: categoria sugerida (ex: "Eletrônicos", "Ferramentas", "Materiais Industriais", "Roupas")
- description: descrição persuasiva em 1-2 parágrafos curtos, destacando características visíveis e usos
- confidence: número de 0 a 1 indicando sua confiança na identificação (0.9+ se claro, 0.5-0.8 se parcial, <0.4 se incerto)

Se a imagem estiver ruim, ambígua, ou não for um produto, retorne confidence baixa (<0.4).`;

function sanitizeModel(model: string): string {
  return model.replace(/^models\//, '');
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 25000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function callGeminiDirect(apiKey: string, model: string, imageBase64: string, mimeType: string) {
  const cleanModel = sanitizeModel(model);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${cleanModel}:generateContent?key=${apiKey}`;

  const body = {
    contents: [{
      parts: [
        { text: SYSTEM_PROMPT + '\n\nResponda APENAS com JSON válido (sem markdown), no formato: {"name":"...","category":"...","description":"...","confidence":0.0}' },
        { inline_data: { mime_type: mimeType, data: imageBase64 } }
      ]
    }],
    generationConfig: {
      temperature: 0.4,
      response_mime_type: 'application/json',
    }
  };

  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text();
    console.error('Gemini direct error:', res.status, errText);
    if (res.status === 401 || res.status === 403) throw new Error('API_KEY_INVALID');
    if (res.status === 429) throw new Error('RATE_LIMIT');
    throw new Error(`Gemini error: ${res.status}`);
  }

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return parseJsonLoose(text);
}

async function callLovableGateway(apiKey: string, model: string, imageBase64: string, mimeType: string) {
  const url = 'https://ai.gateway.lovable.dev/v1/chat/completions';
  const dataUrl = `data:${mimeType};base64,${imageBase64}`;

  const body = {
    model,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Identifique este produto e retorne o JSON estruturado.' },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      },
    ],
    tools: [{
      type: 'function',
      function: {
        name: 'submit_product',
        description: 'Submete os dados do produto identificado',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Nome do produto (máx 80 chars)' },
            category: { type: 'string', description: 'Categoria sugerida' },
            description: { type: 'string', description: 'Descrição persuasiva 1-2 parágrafos' },
            confidence: { type: 'number', description: 'Confiança 0-1' },
          },
          required: ['name', 'category', 'description', 'confidence'],
          additionalProperties: false,
        },
      },
    }],
    tool_choice: { type: 'function', function: { name: 'submit_product' } },
  };

  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text();
    console.error('Lovable gateway error:', res.status, errText);
    if (res.status === 402) throw new Error('CREDITS_EXHAUSTED');
    if (res.status === 429) throw new Error('RATE_LIMIT');
    if (res.status === 401) throw new Error('API_KEY_INVALID');
    throw new Error(`AI gateway error: ${res.status}`);
  }

  const data = await res.json();
  const toolCall = data?.choices?.[0]?.message?.tool_calls?.[0];
  if (toolCall?.function?.arguments) {
    return JSON.parse(toolCall.function.arguments);
  }
  const text = data?.choices?.[0]?.message?.content || '';
  return parseJsonLoose(text);
}

function parseJsonLoose(text: string) {
  if (!text) throw new Error('Empty AI response');
  const cleaned = text.replace(/```json\s*/g, '').replace(/```/g, '').trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('No JSON found in response');
  return JSON.parse(match[0]);
}

serve(async (req) => {
  // Reinforced CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return json({ error: 'METHOD_NOT_ALLOWED', message: 'Use POST' }, 405);
  }

  try {
    // Auth
    const authHeader = req.headers.get('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return json({ error: 'UNAUTHORIZED', message: 'Token de autenticação ausente.' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } }
    );

    const token = authHeader.replace('Bearer ', '');
    const { data: claims, error: authErr } = await supabase.auth.getClaims(token);
    if (authErr || !claims?.claims) {
      return json({ error: 'UNAUTHORIZED', message: 'Sessão inválida ou expirada.' }, 401);
    }

    // Body — parse safely
    let payload: { image_base64?: unknown; mime_type?: unknown };
    try {
      payload = await req.json();
    } catch {
      return json({ error: 'BAD_JSON', message: 'Corpo da requisição inválido (JSON malformado).' }, 400);
    }

    const { image_base64, mime_type } = payload;
    if (!image_base64 || typeof image_base64 !== 'string') {
      return json({ error: 'NO_IMAGE', message: 'Campo image_base64 obrigatório.' }, 400);
    }

    // Explicit size validation (5MB base64 ≈ 3.75MB binary)
    const sizeKb = Math.round(image_base64.length / 1024);
    const MAX_BASE64_BYTES = 5 * 1024 * 1024;
    if (image_base64.length > MAX_BASE64_BYTES) {
      return json({
        error: 'IMAGE_TOO_LARGE',
        message: `Imagem muito grande (${sizeKb} KB). Tente uma foto menor.`,
      }, 413);
    }

    const mt = (mime_type && typeof mime_type === 'string') ? mime_type : 'image/jpeg';

    // Load AI config
    const adminSupabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    );

    const { data: aiConfig, error: cfgErr } = await adminSupabase
      .from('ai_automation_config')
      .select('ai_provider, ai_model, gemini_api_key')
      .single();

    if (cfgErr || !aiConfig) {
      return json({
        error: 'NO_CONFIG',
        message: 'Configure uma IA antes de usar este recurso (Configurações > IA da Loja).',
      }, 400);
    }

    const provider = aiConfig.ai_provider || 'lovable_cloud';
    const model = aiConfig.ai_model || (provider === 'google_gemini' ? 'gemini-2.5-flash' : 'google/gemini-3-flash-preview');

    // Entry log (after we know provider/model/size)
    console.log(`[scan-product-image] payload=${sizeKb}KB provider=${provider} model=${model} mime=${mt}`);

    // Validate vision support
    if (!VISION_MODELS.has(sanitizeModel(model))) {
      return json({
        error: 'NO_VISION',
        message: 'O modelo selecionado não suporta análise de imagens. Troque em Configurações > IA da Loja.',
        current_model: model,
      }, 400);
    }

    // Route to provider
    let result: any;
    try {
      if (provider === 'google_gemini') {
        if (!aiConfig.gemini_api_key) {
          return json({
            error: 'NO_API_KEY',
            message: 'API Key do Google Gemini não configurada em Configurações > IA da Loja.',
          }, 400);
        }
        result = await callGeminiDirect(aiConfig.gemini_api_key, model, image_base64, mt);
      } else {
        const lovableKey = Deno.env.get('LOVABLE_API_KEY');
        if (!lovableKey) {
          return json({
            error: 'NO_API_KEY',
            message: 'LOVABLE_API_KEY não configurada no servidor.',
          }, 500);
        }
        result = await callLovableGateway(lovableKey, model, image_base64, mt);
      }
    } catch (e: any) {
      const code = e?.name === 'AbortError' ? 'TIMEOUT' : (e?.message || 'UNKNOWN');
      const map: Record<string, { status: number; msg: string }> = {
        API_KEY_INVALID: { status: 401, msg: 'API key inválida — verifique em Configurações > IA da Loja.' },
        RATE_LIMIT: { status: 429, msg: 'Muitas requisições — aguarde alguns segundos e tente novamente.' },
        CREDITS_EXHAUSTED: { status: 402, msg: 'Créditos de IA esgotados — adicione em Workspace > Usage.' },
        TIMEOUT: { status: 504, msg: 'IA demorou demais para responder — tente uma foto menor ou novamente.' },
      };
      const mapped = map[code];
      if (mapped) {
        return json({ error: code, message: mapped.msg }, mapped.status);
      }
      console.error('AI call failed:', e);
      return json({ error: 'AI_FAILED', message: `Falha ao processar imagem: ${e?.message || 'erro desconhecido'}` }, 500);
    }

    // Normalize result
    const name = String(result?.name || '').slice(0, 80);
    const category = String(result?.category || '');
    const description = String(result?.description || '');
    const confidence = Math.max(0, Math.min(1, Number(result?.confidence) || 0));

    if (confidence < 0.4) {
      return json({
        needs_manual: true,
        confidence,
        message: 'Imagem pouco nítida — tente outra foto ou preencha manualmente.',
        partial: { name, category, description },
      }, 200);
    }

    return json({
      name,
      category,
      description,
      confidence,
      provider,
      model,
    }, 200);
  } catch (e: any) {
    console.error('scan-product-image fatal:', e);
    return json({ error: 'FATAL', message: e?.message || 'Erro interno inesperado.' }, 500);
  }
});
