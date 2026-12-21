import type { ServerProviderCreditBalance } from "@t3tools/contracts";
import { hasReadableUsageCredits } from "@t3tools/shared/usageLimits";
import { useGT, useLocale } from "gt-react";

const DECIMAL_CREDITS = /^-?\d+(?:\.\d+)?$/;

export function useUsageCreditValue(
  credits: ServerProviderCreditBalance | undefined,
): string | null {
  const gt = useGT();
  const locale = useLocale();
  if (!hasReadableUsageCredits(credits)) return null;
  if (credits.unlimited) return gt("Unlimited", { $context: "ChatGPT credit balance" });
  const balance = credits.balance?.trim();
  if (!balance || !DECIMAL_CREDITS.test(balance)) return balance ?? null;
  const fractionDigits = balance.split(".")[1]?.length ?? 0;
  if (fractionDigits > 20) return balance;
  const { format } = new Intl.NumberFormat(locale, { maximumFractionDigits: fractionDigits });
  // Intl accepts a decimal string without first rounding it through Number.
  const amount = (format as typeof format & ((value: string) => string))(balance);
  return gt("{amount} credits", { amount });
}

export function RemainingCredits({
  credits,
}: {
  readonly credits: ServerProviderCreditBalance | undefined;
}) {
  const gt = useGT();
  const value = useUsageCreditValue(credits);
  if (value === null) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs">
      <span className="text-muted-foreground">{gt("Remaining credits")}</span>
      <span className="font-medium wrap-anywhere text-foreground tabular-nums">{value}</span>
    </div>
  );
}
