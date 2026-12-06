// Fixed so the seed script, the pages and the e2e suite agree without env vars.
export const ORGANIZATION_ID = "acme-org";

// Fake, low-entropy credentials for local use only.
export const OWNER = {
  name: "Alice Owner",
  email: "alice@example.dev",
  password: "alice-password-123",
};

export const MEMBER = {
  name: "Maya Member",
  email: "maya@example.dev",
  password: "maya-password-123",
};

/** Has an account but no organization yet: the invitation's target. */
export const INVITEE = {
  name: "Ivan Invitee",
  email: "ivan@example.dev",
  password: "ivan-password-123",
};
