/** Shared type definitions for eBay API payloads and internal structures. */

export interface EbayAmount {
  value?: string;
  currency?: string;
}

/** eBay's standard error envelope. `longMessage` and `subdomain` are often absent. */
export interface EbayError {
  errorId?: number;
  domain?: string;
  subdomain?: string;
  category?: string;
  message?: string;
  longMessage?: string;
  inputRefIds?: string[];
  outputRefIds?: string[];
  parameters?: Array<{ name?: string; value?: string }>;
}

export interface EbayErrorEnvelope {
  errors?: EbayError[];
  warnings?: EbayError[];
}

export interface PagedEnvelope<T> {
  href?: string;
  limit?: number;
  offset?: number;
  total?: number;
  next?: string;
  prev?: string;
  size?: number;
  warnings?: EbayError[];
  items?: T[];
}

export interface ItemSummary {
  itemId?: string;
  legacyItemId?: string;
  title?: string;
  price?: EbayAmount;
  condition?: string;
  conditionId?: string;
  categories?: Array<{ categoryId?: string; categoryName?: string }>;
  seller?: { username?: string; feedbackPercentage?: string; feedbackScore?: number };
  buyingOptions?: string[];
  itemWebUrl?: string;
  itemCreationDate?: string;
  bidCount?: number;
  watchCount?: number;
  shippingOptions?: Array<{ shippingCost?: EbayAmount; shippingCostType?: string }>;
  image?: { imageUrl?: string };
}

export interface OfferSummary {
  offerId?: string;
  sku?: string;
  marketplaceId?: string;
  format?: string;
  status?: string;
  listingId?: string;
  availableQuantity?: number;
  categoryId?: string;
  listingDescription?: string;
  pricingSummary?: { price?: EbayAmount };
  listing?: { listingId?: string; listingStatus?: string; soldQuantity?: number };
}

export interface FinanceTransaction {
  transactionId?: string;
  orderId?: string;
  transactionType?: string;
  transactionStatus?: string;
  transactionDate?: string;
  amount?: EbayAmount;
  feeType?: string;
  bookingEntry?: string;
  buyer?: { username?: string };
  payoutId?: string;
  totalFeeBasisAmount?: EbayAmount;
  orderLineItems?: Array<{ lineItemId?: string; feeBasisAmount?: EbayAmount; marketplaceFees?: unknown[] }>;
  references?: Array<{ referenceId?: string; referenceType?: string }>;
}

/** Normalized result of the fee engine. All values in USD. */
export interface Economics {
  itemPrice: number;
  shippingCollected: number;
  salesTax: number;
  totalSale: number;
  finalValueFee: number;
  perOrderFee: number;
  adFee: number;
  internationalFee: number;
  ebayFeesTotal: number;
  shippingLabel: number;
  packing: number;
  insurance: number;
  cogs: number;
  otherCosts: number;
  costsTotal: number;
  netProfit: number;
  takeRatePct: number;
  marginPct: number;
}

export interface FeeInputs {
  itemPrice: number;
  storeTier: StoreTier;
  sellerStandard: SellerStandard;
  adRatePct: number;
  salesTaxPct: number;
  shippingChargedToBuyer: number;
  shippingLabelCost: number;
  packingCost: number;
  insuranceCost: number;
  cogs: number;
  otherCosts: number;
  international: boolean;
  /**
   * When true, insurance is recomputed from the item price on every evaluation
   * instead of using the fixed `insuranceCost`. This matters for the price
   * solver: insurance scales with declared value, so holding it fixed while
   * bisecting makes the solver converge on a price that misses the target.
   */
  autoInsurance?: boolean;
}

export type StoreTier = "none" | "starter" | "basic" | "premium" | "anchor";
export type SellerStandard = "top_rated_plus" | "above_standard" | "below_standard" | "very_high_inad";
