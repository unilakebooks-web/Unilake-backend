// The seller's GST registration, printed on the Bill of Supply and used as the starting value on the
// preview fee invoice. One place, so the two cannot differ.
export const SELLER_GSTIN = "09AYYPG0946P1ZG";

// The registered business address printed in the footer of every promotional email. The same lines as the
// Bill of Supply (services/billOfSupply.service.ts SELLER_LINES, which is private there): change both together.
export const SELLER_NAME = "Unilake Creations";
export const SELLER_ADDRESS_LINES = [
  "971, Babulal Karkhana",
  "Jhansi - 284001",
  "Uttar Pradesh",
];
