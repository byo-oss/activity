import { defineErrorCodes } from "better-auth";

/**
 * Every error code activity answers with. Endpoints throw them with
 * `APIError.from(status, ACTIVITY_ERROR_CODES.X)`.
 * `ORGANIZATION_PLUGIN_REQUIRED` is also thrown at boot (from `init`) as a
 * plain `Error` whose message contains the code.
 */
export const ACTIVITY_ERROR_CODES = defineErrorCodes({
  ORGANIZATION_PLUGIN_REQUIRED:
    "Activity needs the better-auth organization plugin installed",
  ACTIVITY_FORBIDDEN: "You are not allowed to read this activity",
  ACTIVITY_TYPE_INVALID:
    "The activity type must look like noun.verb.past_tense in lower case, three dot-separated parts",
  ACTIVITY_TYPE_RESERVED: "This activity type is reserved",
  ACTIVITY_AUDIENCE_INVALID:
    "The audience needs a user for `user` rows and an organization for `organization` and `admin` rows",
  ACTIVITY_RANGE_INVALID:
    "The date range is missing, reversed or longer than 366 days",
  ACTIVITY_CURSOR_INVALID: "Invalid cursor",
});

export type ActivityErrorCode = keyof typeof ACTIVITY_ERROR_CODES;
