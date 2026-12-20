import { z } from "zod";

// The two extra fields the public forms send so the server can spot scripts.
// Both are optional here, so the answer to a missing open time is decided in one
// place (middlewares/guardForm.ts).
// `confirm_ref` is the hidden field; a person never fills it. `formAgeMs` is
// how long the page had been open when the form was sent. `confirm_ref`
// accepts any type on purpose: a value that is not a string is still a filled
// hidden field, and rejecting it with an error would tell a script it was caught.
export const formSpamFields = {
  confirm_ref: z.unknown().optional(),
  formAgeMs: z.number().finite().optional(),
};
