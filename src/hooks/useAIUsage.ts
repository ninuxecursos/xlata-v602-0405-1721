import { useQuery } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';

export interface AIUsageCategory {
  type: string;
  label: string;
  count: number;
  limit: number;
}

export interface AIUsageData {
  categories: AIUsageCategory[];
  totalCalls: number;
  totalLimit: number;
  isLoading: boolean;
}

const GEMINI_FREE_LIMITS: Record<string, { limit: number; label: string }> = {
  product_generation: { limit: 500, label: 'Produtos gerados' },
  image_generation: { limit: 50, label: 'Imagens geradas' },
  seo_article: { limit: 500, label: 'Artigos SEO' },
};

export function useAIUsage(): AIUsageData {
  const { data, isLoading } = useQuery({
    queryKey: ['ai-usage-today'],
    queryFn: async () => {
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);

      const { data: logs, error } = await supabase
        .from('ai_usage_log')
        .select('usage_type')
        .gte('created_at', todayStart.toISOString());

      if (error) {
        console.error('Error fetching AI usage:', error);
        return [];
      }
      return logs || [];
    },
    refetchInterval: 30000, // refresh every 30s
  });

  const counts: Record<string, number> = {};
  (data || []).forEach((log: { usage_type: string }) => {
    counts[log.usage_type] = (counts[log.usage_type] || 0) + 1;
  });

  const categories: AIUsageCategory[] = Object.entries(GEMINI_FREE_LIMITS).map(
    ([type, { limit, label }]) => ({
      type,
      label,
      count: counts[type] || 0,
      limit,
    })
  );

  const totalCalls = categories.reduce((sum, c) => sum + c.count, 0);
  const totalLimit = 500;

  return { categories, totalCalls, totalLimit, isLoading };
}
