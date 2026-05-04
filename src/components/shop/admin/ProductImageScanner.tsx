import { useRef, useState } from 'react';
import { Camera, Upload, Loader2, RefreshCw, Sparkles, X, Check, AlertTriangle, ChevronDown, ChevronUp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { supabase } from '@/integrations/supabase/client';
import { toast } from 'sonner';

export interface ScanResult {
  name: string;
  category: string;
  description: string;
  confidence: number;
}

interface ProductImageScannerProps {
  open: boolean;
  onClose: () => void;
  onApply: (data: ScanResult) => void;
}

type ScanState = 'idle' | 'preview' | 'scanning' | 'result' | 'error';

interface CompressOpts { maxDim: number; quality: number }

// Single-pass compression with adjustable params
function compressOnce(file: File, opts: CompressOpts): Promise<{ base64: string; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      let { width, height } = img;
      const { maxDim, quality } = opts;
      if (width > maxDim || height > maxDim) {
        if (width > height) {
          height = (height * maxDim) / width;
          width = maxDim;
        } else {
          width = (width * maxDim) / height;
          height = maxDim;
        }
      }
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return reject(new Error('No canvas context'));
      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob(
        (blob) => {
          if (!blob) return reject(new Error('Blob failed'));
          const reader = new FileReader();
          reader.onloadend = () => {
            const dataUrl = reader.result as string;
            const base64 = dataUrl.split(',')[1] || '';
            resolve({ base64, mimeType: 'image/jpeg' });
          };
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        },
        'image/jpeg',
        quality
      );
    };
    img.onerror = () => reject(new Error('Image load failed'));
    img.src = URL.createObjectURL(file);
  });
}

// Adaptive 2-pass compression — keeps base64 small enough for the edge function
async function compressAdaptive(file: File): Promise<{ base64: string; mimeType: string; sizeKb: number }> {
  const passes: CompressOpts[] = [
    { maxDim: 1024, quality: 0.7 },
    { maxDim: 800, quality: 0.6 },
    { maxDim: 640, quality: 0.5 },
  ];
  const limits = [700 * 1024, 1024 * 1024, Infinity]; // bytes of base64

  let last: { base64: string; mimeType: string } | null = null;
  for (let i = 0; i < passes.length; i++) {
    last = await compressOnce(file, passes[i]);
    if (last.base64.length <= limits[i]) {
      return { ...last, sizeKb: Math.round(last.base64.length / 1024) };
    }
  }
  return { ...(last as { base64: string; mimeType: string }), sizeKb: Math.round((last?.base64.length || 0) / 1024) };
}

export function ProductImageScanner({ open, onClose, onApply }: ProductImageScannerProps) {
  const [state, setState] = useState<ScanState>('idle');
  const [previewUrl, setPreviewUrl] = useState<string>('');
  const [pending, setPending] = useState<{ base64: string; mimeType: string; sizeKb: number } | null>(null);
  const [result, setResult] = useState<ScanResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [errorDetail, setErrorDetail] = useState<string>('');
  const [showDetail, setShowDetail] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);

  const reset = () => {
    setState('idle');
    setPreviewUrl('');
    setPending(null);
    setResult(null);
    setErrorMsg('');
    setErrorDetail('');
    setShowDetail(false);
  };

  const handleClose = () => {
    reset();
    onClose();
  };

  const handleFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      toast.error('Selecione uma imagem');
      return;
    }
    try {
      setPreviewUrl(URL.createObjectURL(file));
      const compressed = await compressAdaptive(file);
      setPending(compressed);
      setState('preview');
    } catch (err) {
      console.error(err);
      toast.error('Falha ao processar imagem');
    }
  };

  const handleScan = async () => {
    if (!pending) return;
    setState('scanning');
    setErrorMsg('');
    setErrorDetail('');

    try {
      const { data, error } = await supabase.functions.invoke('scan-product-image', {
        body: { image_base64: pending.base64, mime_type: pending.mimeType },
      });

      if (error) {
        // Robust parse of FunctionsHttpError context (json → text fallback)
        const ctx: any = (error as any).context;
        let msg = error.message || 'Falha ao analisar imagem';
        let raw = '';
        if (ctx) {
          try {
            const parsed = await ctx.clone().json();
            if (parsed?.message) msg = parsed.message;
            raw = JSON.stringify(parsed, null, 2);
          } catch {
            try {
              raw = await ctx.text();
              if (raw) {
                try {
                  const j = JSON.parse(raw);
                  if (j?.message) msg = j.message;
                } catch { /* keep raw text */ }
              }
            } catch { /* ignore */ }
          }
        }
        setErrorMsg(msg);
        setErrorDetail(raw || `${error.name || 'Error'}: ${error.message || ''}`);
        setState('error');
        return;
      }

      if (data?.needs_manual) {
        setErrorMsg(data.message || 'Confiança baixa — preencha manualmente.');
        setErrorDetail(JSON.stringify(data, null, 2));
        setState('error');
        return;
      }

      setResult({
        name: data.name || '',
        category: data.category || '',
        description: data.description || '',
        confidence: data.confidence || 0,
      });
      setState('result');
    } catch (e: any) {
      console.error(e);
      setErrorMsg(e?.message || 'Erro inesperado');
      setErrorDetail(String(e?.stack || e?.message || e));
      setState('error');
    }
  };

  const handleApply = () => {
    if (!result) return;
    onApply(result);
    toast.success('Produto identificado! Revise antes de salvar.');
    handleClose();
  };

  const confidenceBadge = (c: number) => {
    if (c >= 0.85) return <Badge className="bg-emerald-100 text-emerald-700 border-emerald-200">Alta {Math.round(c * 100)}%</Badge>;
    if (c >= 0.6) return <Badge className="bg-amber-100 text-amber-700 border-amber-200">Média {Math.round(c * 100)}%</Badge>;
    return <Badge className="bg-red-100 text-red-700 border-red-200">Baixa {Math.round(c * 100)}%</Badge>;
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && handleClose()}>
      <DialogContent className="max-w-lg bg-white">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-gray-900">
            <Sparkles className="w-5 h-5 text-emerald-600" />
            Escanear Produto por Foto
          </DialogTitle>
        </DialogHeader>

        {/* Hidden inputs */}
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          className="hidden"
          onChange={handleFileSelected}
        />
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={handleFileSelected}
        />

        {/* IDLE */}
        {state === 'idle' && (
          <div className="space-y-3 py-2">
            <p className="text-sm text-gray-600">
              Tire ou envie uma foto do produto. A IA vai identificar nome, categoria sugerida e gerar uma descrição.
            </p>
            <div className="grid grid-cols-2 gap-3">
              <Button
                type="button"
                onClick={() => cameraInputRef.current?.click()}
                className="h-24 flex flex-col gap-2 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200"
                variant="outline"
              >
                <Camera className="w-6 h-6" />
                <span>Tirar Foto</span>
              </Button>
              <Button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="h-24 flex flex-col gap-2 bg-gray-50 hover:bg-gray-100 text-gray-700 border border-gray-200"
                variant="outline"
              >
                <Upload className="w-6 h-6" />
                <span>Enviar Imagem</span>
              </Button>
            </div>
          </div>
        )}

        {/* PREVIEW */}
        {state === 'preview' && previewUrl && pending && (
          <div className="space-y-3">
            <img
              src={previewUrl}
              alt="Preview"
              className="w-full h-64 object-contain rounded-lg bg-gray-50 border border-gray-200"
            />
            <div className="flex items-center justify-center">
              <Badge variant="outline" className="bg-gray-50 text-gray-600 border-gray-200 text-xs">
                📦 {pending.sizeKb} KB · pronto para enviar
              </Badge>
            </div>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={reset}
                className="flex-1 bg-white text-gray-700 border-gray-300 hover:bg-gray-50"
              >
                <RefreshCw className="w-4 h-4 mr-2" />
                Trocar
              </Button>
              <Button
                type="button"
                onClick={handleScan}
                className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white"
              >
                <Sparkles className="w-4 h-4 mr-2" />
                Analisar
              </Button>
            </div>
          </div>
        )}

        {/* SCANNING */}
        {state === 'scanning' && (
          <div className="py-12 flex flex-col items-center gap-4">
            <Loader2 className="w-10 h-10 animate-spin text-emerald-600" />
            <p className="text-sm text-gray-600">Analisando imagem com IA...</p>
            {previewUrl && (
              <img src={previewUrl} alt="" className="w-32 h-32 object-cover rounded-lg opacity-50" />
            )}
          </div>
        )}

        {/* RESULT */}
        {state === 'result' && result && (
          <div className="space-y-3 max-h-[60vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <span className="text-sm text-gray-600">Confiança da IA:</span>
              {confidenceBadge(result.confidence)}
            </div>

            {previewUrl && (
              <img src={previewUrl} alt="" className="w-full h-32 object-contain rounded-lg bg-gray-50 border border-gray-200" />
            )}

            <div>
              <Label className="text-gray-700 text-sm">Nome</Label>
              <Input
                value={result.name}
                onChange={(e) => setResult({ ...result, name: e.target.value })}
                className="mt-1 bg-white text-gray-900 border-gray-300"
                maxLength={80}
              />
            </div>

            <div>
              <Label className="text-gray-700 text-sm">Categoria sugerida</Label>
              <Input
                value={result.category}
                onChange={(e) => setResult({ ...result, category: e.target.value })}
                className="mt-1 bg-white text-gray-900 border-gray-300"
              />
              <p className="text-xs text-gray-500 mt-1">
                💡 A categoria final é selecionada manualmente no formulário.
              </p>
            </div>

            <div>
              <Label className="text-gray-700 text-sm">Descrição</Label>
              <Textarea
                value={result.description}
                onChange={(e) => setResult({ ...result, description: e.target.value })}
                rows={5}
                className="mt-1 bg-white text-gray-900 border-gray-300 resize-none"
              />
            </div>

            <div className="flex gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={handleClose}
                className="flex-1 bg-white text-gray-700 border-gray-300 hover:bg-gray-50"
              >
                <X className="w-4 h-4 mr-2" />
                Descartar
              </Button>
              <Button
                type="button"
                onClick={handleApply}
                className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white"
              >
                <Check className="w-4 h-4 mr-2" />
                Aplicar ao Produto
              </Button>
            </div>
          </div>
        )}

        {/* ERROR */}
        {state === 'error' && (
          <div className="space-y-3">
            <div className="flex items-start gap-3 p-3 bg-amber-50 border border-amber-200 rounded-lg">
              <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
              <p className="text-sm text-amber-800">{errorMsg}</p>
            </div>

            {errorDetail && (
              <div className="text-xs">
                <button
                  type="button"
                  onClick={() => setShowDetail((v) => !v)}
                  className="flex items-center gap-1 text-gray-500 hover:text-gray-700"
                >
                  {showDetail ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                  {showDetail ? 'Ocultar detalhes técnicos' : 'Ver detalhes técnicos'}
                </button>
                {showDetail && (
                  <pre className="mt-2 max-h-40 overflow-auto p-2 bg-gray-50 border border-gray-200 rounded text-[11px] text-gray-700 whitespace-pre-wrap break-all">
                    {errorDetail}
                  </pre>
                )}
              </div>
            )}

            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={handleClose}
                className="flex-1 bg-white text-gray-700 border-gray-300 hover:bg-gray-50"
              >
                Preencher manualmente
              </Button>
              <Button
                type="button"
                onClick={reset}
                className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white"
              >
                <RefreshCw className="w-4 h-4 mr-2" />
                Tentar outra foto
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
