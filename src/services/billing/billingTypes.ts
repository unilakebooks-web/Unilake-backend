// Shared by the billing numbering code and the PDF renderers.
// All money values are decimal strings with exactly 2 decimals, for example "49.00".

export type BillingDocType = "BOS" | "RV" | "INV" | "RFV" | "CN";

export interface BillingParty {
  name: string;
  addressLines: string[];
  stateName: string;
  stateCode: string;
  contact: string;
}

export interface BillingPlace {
  stateName: string;
  stateCode: string;
}

export interface BillingPdfInput {
  docType: BillingDocType;
  serial: string;
  issueDate: Date;
  customer: BillingParty;
  placeOfSupply: BillingPlace;
  description: string;
  hsnOrSac: string;
  quantity: number;
  rate?: string;
  amount: string;
  discount?: string;
  grandTotal: string;
  advanceRefSerial?: string;
  lessAdvance?: string;
  balancePayable?: string;
  offerValidTill?: Date;
  paymentRef?: string;
  advanceDate?: Date;
  taxableValue?: string;
  cgst?: string;
  sgst?: string;
  igst?: string;
  roundOff?: string;
  originalSerial?: string;
  originalDate?: Date;
  refundAmount?: string;
  reason?: string;
}
