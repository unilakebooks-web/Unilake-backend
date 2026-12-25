// The GST state and union territory codes: the two digit code printed with the place of supply on every billing
// document, and the lookup from the state name a customer typed or picked.
//
// Source: the official GST e-invoice portal master codes, https://einvoice1.gst.gov.in/Others/MasterCodes
// (state codes 1 to 38, no 28; checked 25 Dec 2026). Two deliberate differences from that table:
//  - 25 Daman and Diu and 26 Dadra and Nagar Haveli are one union territory since 26 Jan 2020 and are
//    registered under 26, so 25 is not offered and both old names resolve to 26.
//  - 96, 97 and 99 (other country, other territory) are not places a customer can ship a book to.
// 36 codes in all. The lookup returns null for anything it does not know: a wrong state would put the wrong
// tax (CGST and SGST or IGST) on a document, so it never guesses.

export type GstState = { code: string; name: string };

export const GST_STATES: readonly GstState[] = [
  { code: "01", name: "Jammu and Kashmir" },
  { code: "02", name: "Himachal Pradesh" },
  { code: "03", name: "Punjab" },
  { code: "04", name: "Chandigarh" },
  { code: "05", name: "Uttarakhand" },
  { code: "06", name: "Haryana" },
  { code: "07", name: "Delhi" },
  { code: "08", name: "Rajasthan" },
  { code: "09", name: "Uttar Pradesh" },
  { code: "10", name: "Bihar" },
  { code: "11", name: "Sikkim" },
  { code: "12", name: "Arunachal Pradesh" },
  { code: "13", name: "Nagaland" },
  { code: "14", name: "Manipur" },
  { code: "15", name: "Mizoram" },
  { code: "16", name: "Tripura" },
  { code: "17", name: "Meghalaya" },
  { code: "18", name: "Assam" },
  { code: "19", name: "West Bengal" },
  { code: "20", name: "Jharkhand" },
  { code: "21", name: "Odisha" },
  { code: "22", name: "Chhattisgarh" },
  { code: "23", name: "Madhya Pradesh" },
  { code: "24", name: "Gujarat" },
  { code: "26", name: "Dadra and Nagar Haveli and Daman and Diu" },
  { code: "27", name: "Maharashtra" },
  { code: "29", name: "Karnataka" },
  { code: "30", name: "Goa" },
  { code: "31", name: "Lakshadweep" },
  { code: "32", name: "Kerala" },
  { code: "33", name: "Tamil Nadu" },
  { code: "34", name: "Puducherry" },
  { code: "35", name: "Andaman and Nicobar Islands" },
  { code: "36", name: "Telangana" },
  { code: "37", name: "Andhra Pradesh" },
  { code: "38", name: "Ladakh" },
];

// Other names in common use, already in the normalised form of normaliseStateText (lower case, "and", single
// spaces). The official names above are matched too, without being repeated here.
const ALIASES: Readonly<Record<string, string>> = {
  "jammu kashmir": "01",
  "j and k": "01",
  jk: "01",
  hp: "02",
  pb: "03",
  uttaranchal: "05",
  hr: "06",
  "new delhi": "07",
  "nct of delhi": "07",
  "nct delhi": "07",
  "national capital territory of delhi": "07",
  dl: "07",
  rj: "08",
  up: "09",
  br: "10",
  sk: "11",
  ar: "12",
  nl: "13",
  mn: "14",
  mz: "15",
  tr: "16",
  ml: "17",
  as: "18",
  wb: "19",
  bengal: "19",
  jh: "20",
  orissa: "21",
  od: "21",
  chattisgarh: "22",
  chhatisgarh: "22",
  cg: "22",
  mp: "23",
  gj: "24",
  "dadra and nagar haveli": "26",
  "daman and diu": "26",
  "daman diu": "26",
  "dadra nagar haveli": "26",
  "dadra nagar haveli daman diu": "26",
  "dadra and nagar haveli daman and diu": "26",
  dnhdd: "26",
  dh: "26",
  mh: "27",
  ka: "29",
  "lakshadweep islands": "31",
  kl: "32",
  tamilnadu: "33",
  tn: "33",
  pondicherry: "34",
  py: "34",
  "andaman nicobar": "35",
  "andaman and nicobar": "35",
  "andaman nicobar islands": "35",
  an: "35",
  telengana: "36",
  tg: "36",
  ts: "36",
  ap: "37",
  la: "38",
};

/**
 * Lower case, accents dropped, "&" read as "and", punctuation turned into single spaces. "Jammu & Kashmir",
 * "jammu and kashmir" and "JAMMU  AND  KASHMIR." all give the same text.
 */
export function normaliseStateText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

const BY_CODE = new Map(GST_STATES.map((s) => [s.code, s]));
const BY_NAME = new Map<string, string>([
  ...GST_STATES.map((s) => [normaliseStateText(s.name), s.code] as const),
  ...Object.entries(ALIASES),
]);

/** The state for a two digit GST code, or null if the code is not one we offer. */
export function gstStateByCode(code: string): GstState | null {
  return BY_CODE.get(code) ?? null;
}

/**
 * The state for a name as typed or picked, tolerant of case, punctuation, "and" or "&" and the common aliases
 * (Orissa, Pondicherry, ...). Returns null when the text is empty or unknown; never a best guess.
 */
export function gstStateByName(
  value: string | null | undefined
): GstState | null {
  if (!value) return null;
  const code = BY_NAME.get(normaliseStateText(value));
  return code ? (BY_CODE.get(code) ?? null) : null;
}

/** The two digit code for a state name, or null. */
export function gstStateCodeFromName(
  value: string | null | undefined
): string | null {
  return gstStateByName(value)?.code ?? null;
}

/** The longest state text Shiprocket takes on an address (found by trying it on a real test order). */
export const SHIPROCKET_STATE_MAX_LENGTH = 30;

// The only official state name longer than that, as the pincode list spells it ("Dadra & Nagar Haveli & Daman &
// Diu", 34 characters). Shiprocket would refuse it, so it is saved in this shorter spelling, which still reads as
// code 26 in gstStateByName.
const SHORT_SPELLING_OF_26 = "Dadra and Nagar Haveli";

/**
 * The state text to save and send on an address. A text that is too long for Shiprocket and is state 26 becomes
 * the short spelling; anything else is returned unchanged (a text that is too long for another reason stays too
 * long and is refused by the caller).
 */
export function stateForShiprocket(state: string): string {
  // `state` can be missing on an order that is not complete yet: that is left for the caller's own check.
  return state != null &&
    state.length > SHIPROCKET_STATE_MAX_LENGTH &&
    gstStateCodeFromName(state) === "26"
    ? SHORT_SPELLING_OF_26
    : state;
}
