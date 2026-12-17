import { z } from "zod";

// The two extra fields the public forms send so the server can spot scripts.
// Both are optional, so a page loaded before this change still works.
// `confirm_ref` is the hidden field; a person never fills it. `formAgeMs` is
// how long the page had been open when the form was sent.
export const formSpamFields = {
  confirm_ref: z.string().optional(),
  formAgeMs: z.number().finite().optional(),
};
