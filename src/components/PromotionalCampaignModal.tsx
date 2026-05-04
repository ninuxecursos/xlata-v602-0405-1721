import React, { useState } from 'react';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Sparkles, Check, X } from 'lucide-react';
import { usePromotionalCampaign } from '@/hooks/usePromotionalCampaign';
import MercadoPagoCheckout from './MercadoPagoCheckout';
import { PlanData } from '@/types/mercadopago';
import { useAuth } from '@/hooks/useAuth';
import { supabase } from '@/integrations/supabase/client';

const formatBRL = (n: number) =>
  `R$ ${n.toFixed(2).replace('.', ',')}`;

const PromotionalCampaignModal: React.FC = () => {
  const { campaign, open, close, dismiss } = usePromotionalCampaign();
  const { user } = useAuth();
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [planData, setPlanData] = useState<PlanData | null>(null);

  if (!campaign) return null;

  const discount = Math.max(
    0,
    Math.round(((campaign.original_price - campaign.promo_price) / campaign.original_price) * 100)
  );

  const handleAccept = async () => {
    if (!user) return;
    // Buscar tier do plano base para a ativação
    const { data: base } = await supabase
      .from('subscription_plans')
      .select('plan_type, tier, name')
      .eq('plan_id', campaign.base_plan_id)
      .maybeSingle();

    const tier = (base?.tier || 'pro').toLowerCase();
    const planType = base?.plan_type || 'monthly';

    // external_reference customizado: user_<UUID>_campaign_<campaignId>_<periodDays>_<tier>
    // Como precisamos preservar API atual de useMercadoPago, montamos PlanData "sintético"
    // e o create-pix-payment continua usando external_reference baseado em plan_type.
    // Para distinguir promoção, codificamos plan_type especial:
    //   campaign-<campaignId>-<periodDays>-<tier>
    const promoPlanType = `campaign-${campaign.id}-${campaign.promo_period_days}-${tier}`;

    setPlanData({
      id: campaign.id,
      name: `${campaign.title} • ${campaign.promo_period_label}`,
      price: formatBRL(campaign.promo_price),
      amount: campaign.promo_price,
      plan_type: promoPlanType,
    });
    setCheckoutOpen(true);
    close();
  };

  return (
    <>
      <Dialog open={open} onOpenChange={(v) => !v && close()}>
        <DialogContent className="w-[92vw] max-w-md p-0 mx-auto bg-[#0b1220] border-emerald-500/20 rounded-2xl overflow-hidden gap-0">
          {/* Header com gradiente verde */}
          <div className="relative bg-gradient-to-br from-emerald-500/20 via-emerald-500/10 to-transparent p-6 pb-4 border-b border-emerald-500/10">
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-xs font-semibold mb-3">
              <Sparkles className="h-3 w-3" />
              Oferta exclusiva
            </div>
            <h2 className="text-xl font-bold text-white leading-tight">
              {campaign.headline}
            </h2>
            {campaign.description && (
              <p className="text-sm text-white/70 mt-2 leading-relaxed">
                {campaign.description}
              </p>
            )}
          </div>

          {/* Preço */}
          <div className="p-6 space-y-4">
            <div className="rounded-xl bg-white/[0.03] border border-white/10 p-4">
              <div className="flex items-baseline gap-2 flex-wrap">
                <span className="text-sm text-white/40 line-through">
                  {formatBRL(campaign.original_price)}
                </span>
                {discount > 0 && (
                  <span className="text-xs px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 font-bold">
                    -{discount}%
                  </span>
                )}
              </div>
              <div className="flex items-baseline gap-2 mt-1">
                <span className="text-3xl font-bold text-emerald-400">
                  {formatBRL(campaign.promo_price)}
                </span>
                <span className="text-sm text-white/60">
                  / {campaign.promo_period_label}
                </span>
              </div>
              <p className="text-xs text-white/50 mt-2">
                Acesso liberado por <strong className="text-white/80">{campaign.promo_period_days} dias</strong> assim que o pagamento for confirmado.
              </p>
            </div>

            {campaign.benefit_text && (
              <ul className="space-y-2">
                {campaign.benefit_text.split('\n').filter(Boolean).map((line, i) => (
                  <li key={i} className="flex items-start gap-2 text-sm text-white/80">
                    <Check className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
                    <span>{line.trim().replace(/^[-•]\s*/, '')}</span>
                  </li>
                ))}
              </ul>
            )}

            <Button
              onClick={handleAccept}
              className="w-full h-12 bg-emerald-500 hover:bg-emerald-600 text-white font-semibold rounded-xl"
            >
              {campaign.cta_text}
            </Button>

            <div className="flex items-center justify-between text-xs">
              <button
                onClick={close}
                className="text-white/50 hover:text-white/80 transition-colors"
              >
                Lembrar mais tarde
              </button>
              <button
                onClick={() => dismiss(true)}
                className="text-white/30 hover:text-white/60 transition-colors"
              >
                Não mostrar mais
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {planData && (
        <MercadoPagoCheckout
          isOpen={checkoutOpen}
          onClose={() => {
            setCheckoutOpen(false);
            setPlanData(null);
          }}
          selectedPlan={planData}
        />
      )}
    </>
  );
};

export default PromotionalCampaignModal;
