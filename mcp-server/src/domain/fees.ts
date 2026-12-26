/**
 * eBay fee engine — 2026 US schedule, Antiques / Collectibles categories.
 *
 * The critical detail most calculators get wrong: eBay charges the final value
 * fee on the TOTAL amount of the sale, which per eBay's own fee pages includes
 * "the item price, any handling charges, any shipping costs collected from the
 * buyer, sales tax, and any other applicable fees." Sales tax that eBay collects
 * and remits — money the seller never touches — still inflates the fee base.
 *
 * Verified against eBay help pages id=4822 (selling fees) and id=4809 (store
 * selling fees), July 2026.
 */

import type { Economics, FeeInputs, SellerStandard, StoreTier } from "../types.js";

interface TierConfig {
  label: string;
  /** Final value fee rate on the portion up to `threshold`. */
  rate: number;
  threshold: number;
  /** Rate on the portion above `threshold`. */
  overRate: number;
  monthlySubscription: number;
}

export const STORE_TIERS: Record<StoreTier, TierConfig> = {
  none: { label: "No store", rate: 0.136, threshold: 7500, overRate: 0.0235, monthlySubscription: 0 },
  starter: { label: "Starter", rate: 0.136, threshold: 7500, overRate: 0.0235, monthlySubscription: 4.95 },
  basic: { label: "Basic", rate: 0.127, threshold: 2500, overRate: 0.0235, monthlySubscription: 21.95 },
  premium: { label: "Premium", rate: 0.127, threshold: 2500, overRate: 0.0235, monthlySubscription: 59.95 },
  anchor: { label: "Anchor", rate: 0.127, threshold: 2500, overRate: 0.0235, monthlySubscription: 299.95 },
};

/** Top Rated Plus is a multiplier on the FVF; the penalties are additive points. */
const STANDARD_ADJUSTMENTS: Record<SellerStandard, { multiplier: number; addedPoints: number; label: string }> = {
  top_rated_plus: { multiplier: 0.9, addedPoints: 0, label: "Top Rated Plus (−10% FVF)" },
  above_standard: { multiplier: 1, addedPoints: 0, label: "Above Standard" },
  below_standard: { multiplier: 1, addedPoints: 0.06, label: "Below Standard (+6 points)" },
  very_high_inad: { multiplier: 1, addedPoints: 0.05, label: "Very High INAD rate (+5 points)" },
};

const INTERNATIONAL_FEE_RATE = 0.0165;

export function perOrderFee(totalSale: number): number {
  return totalSale <= 10 ? 0.3 : 0.4;
}

export function finalValueFee(totalSale: number, tier: StoreTier, standard: SellerStandard): number {
  const t = STORE_TIERS[tier];
  const adj = STANDARD_ADJUSTMENTS[standard];
  const rate = t.rate + adj.addedPoints;

  const base =
    totalSale <= t.threshold
      ? totalSale * rate
      : t.threshold * rate + (totalSale - t.threshold) * t.overRate;

  return base * adj.multiplier;
}

export function computeEconomics(input: FeeInputs): Economics {
  const itemPrice = Math.max(0, input.itemPrice);
  const shippingCollected = Math.max(0, input.shippingChargedToBuyer);
  const salesTax = (itemPrice + shippingCollected) * (input.salesTaxPct / 100);
  const totalSale = itemPrice + shippingCollected + salesTax;

  const fvf = finalValueFee(totalSale, input.storeTier, input.sellerStandard);
  const order = perOrderFee(totalSale);
  const ad = totalSale * (input.adRatePct / 100);
  const intl = input.international ? totalSale * INTERNATIONAL_FEE_RATE : 0;

  const ebayFeesTotal = fvf + order + ad + intl;

  // Insurance scales with declared value, so it must track the price being
  // evaluated rather than a value captured before the price was known.
  const insurance = input.autoInsurance ? estimateInsurance(itemPrice) : input.insuranceCost;

  const costsTotal =
    input.shippingLabelCost + input.packingCost + insurance + input.cogs + input.otherCosts;

  const netProfit = itemPrice + shippingCollected - ebayFeesTotal - costsTotal;

  return {
    itemPrice,
    shippingCollected,
    salesTax,
    totalSale,
    finalValueFee: fvf,
    perOrderFee: order,
    adFee: ad,
    internationalFee: intl,
    ebayFeesTotal,
    shippingLabel: input.shippingLabelCost,
    packing: input.packingCost,
    insurance,
    cogs: input.cogs,
    otherCosts: input.otherCosts,
    costsTotal,
    netProfit,
    takeRatePct: totalSale > 0 ? (ebayFeesTotal / totalSale) * 100 : 0,
    marginPct: itemPrice > 0 ? (netProfit / itemPrice) * 100 : 0,
  };
}

/**
 * Solve for the item price that yields exactly `targetNetProfit`.
 *
 * The fee function is piecewise (tiered FVF) but monotonic in price, so a
 * bisection converges reliably without any algebra that would need updating
 * whenever eBay changes a bracket.
 */
export function solveMinimumPrice(
  targetNetProfit: number,
  input: Omit<FeeInputs, "itemPrice">
): number {
  let lo = 0;
  let hi = 1_000_000;

  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    const net = computeEconomics({ ...input, itemPrice: mid }).netProfit;
    if (net < targetNetProfit) lo = mid;
    else hi = mid;
  }

  return Math.ceil(hi * 100) / 100;
}

/** ShipCover runs roughly 1.4–1.7% of declared value with a $1.70 floor. */
export function estimateInsurance(declaredValue: number): number {
  return Math.max(1.7, declaredValue * 0.015);
}

export function tierLabel(tier: StoreTier): string {
  return STORE_TIERS[tier].label;
}

export function standardLabel(standard: SellerStandard): string {
  return STANDARD_ADJUSTMENTS[standard].label;
}

/**
 * Parcel-viability check for large flat items. A 48"×48" sign crated at
 * 52×52×6 has length+girth of 168", which exceeds UPS's 165" maximum and
 * USPS's 130" cap — it cannot ship as a parcel by either carrier.
 */
export interface ShippingAssessment {
  longestSide: number;
  girth: number;
  lengthPlusGirth: number;
  volumeCubicInches: number;
  dimensionalWeight: number;
  billableWeight: number;
  verdict: "clean_parcel" | "additional_handling" | "large_package" | "freight_only";
  verdictLabel: string;
  surcharges: string[];
}

export function assessShipping(
  length: number,
  width: number,
  height: number,
  actualWeightLb: number
): ShippingAssessment {
  const dims = [length, width, height].sort((a, b) => b - a);
  const longestSide = dims[0];
  const secondSide = dims[1];
  const girth = 2 * (dims[1] + dims[2]);
  const lengthPlusGirth = longestSide + girth;
  const volume = length * width * height;
  // USPS dropped the dimensional divisor from 166 to 139 in July 2026.
  const dimensionalWeight = Math.ceil(volume / 139);
  const billableWeight = Math.max(actualWeightLb, dimensionalWeight);

  const surcharges: string[] = [];
  let verdict: ShippingAssessment["verdict"];
  let verdictLabel: string;

  if (lengthPlusGirth > 165 || longestSide > 108 || actualWeightLb > 150) {
    verdict = "freight_only";
    verdictLabel = "FREIGHT OR LOCAL PICKUP ONLY";
    surcharges.push(
      `Length + girth is ${lengthPlusGirth}". UPS refuses above 165" (charges $1,875 "Over Maximum Limits") and USPS caps at 130". Neither carrier will take this as a parcel.`
    );
  } else if (lengthPlusGirth > 130 || longestSide > 96 || volume > 17280 || actualWeightLb > 110) {
    verdict = "large_package";
    verdictLabel = "UPS ONLY — LARGE PACKAGE SURCHARGE";
    surcharges.push(
      `Large Package Surcharge: $219.50–$286.00 commercial, $254.50–$331.00 residential, with a 90 lb minimum billable weight. USPS is out (length + girth ${lengthPlusGirth}" exceeds 130").`
    );
  } else if (longestSide > 48 || secondSide > 30 || lengthPlusGirth > 105 || volume > 10368 || actualWeightLb > 50) {
    verdict = "additional_handling";
    verdictLabel = "PARCEL — UPS ADDITIONAL HANDLING";
    surcharges.push("UPS Additional Handling: $26.75–$58.75.");
  } else {
    verdict = "clean_parcel";
    verdictLabel = "CLEAN PARCEL";
  }

  if (lengthPlusGirth <= 130) {
    if (longestSide > 30) surcharges.push("USPS length surcharge: +$10.00 for packages over 30\" long.");
    else if (longestSide > 22) surcharges.push("USPS length surcharge: +$4.50 for 22–30\" long.");
    if (volume > 3456) surcharges.push("USPS volume surcharge: +$21.00 for over 2 cubic feet.");
  }
  if (volume > 1728) {
    surcharges.push(
      `Over 1 cubic foot, so billed on dimensional weight when it exceeds actual: dim ${dimensionalWeight} lb vs actual ${actualWeightLb} lb — you pay on ${billableWeight} lb.`
    );
  }

  return {
    longestSide,
    girth,
    lengthPlusGirth,
    volumeCubicInches: volume,
    dimensionalWeight,
    billableWeight,
    verdict,
    verdictLabel,
    surcharges,
  };
}
