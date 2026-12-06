import { auth } from "../src/lib/auth.ts";
import { INVITEE, MEMBER, ORGANIZATION_ID, OWNER } from "../src/lib/constants.ts";

const { adapter, internalAdapter } = await auth.$context;

async function ensureUser(user: typeof OWNER) {
  const existing = await internalAdapter.findUserByEmail(user.email);
  if (existing) return existing.user.id;
  const { user: created } = await auth.api.signUpEmail({ body: user });
  // better-auth lists a user's invitations only once their email is verified
  await internalAdapter.updateUser(created.id, { emailVerified: true });
  return created.id;
}

const ownerId = await ensureUser(OWNER);
const memberId = await ensureUser(MEMBER);
await ensureUser(INVITEE);

// An organization with a fixed id, which the API can't set, so it goes through
// the adapter. Rows written this way aren't captured, so the feed starts empty
// and shows only what the people do afterwards.
const existing = await adapter.findOne({
  model: "organization",
  where: [{ field: "id", value: ORGANIZATION_ID }],
});
if (!existing) {
  await adapter.create({
    model: "organization",
    forceAllowId: true,
    data: { id: ORGANIZATION_ID, name: "Acme", slug: "acme", createdAt: new Date() },
  });
  for (const [userId, role] of [
    [ownerId, "owner"],
    [memberId, "member"],
  ] as const) {
    await adapter.create({
      model: "member",
      data: { organizationId: ORGANIZATION_ID, userId, role, createdAt: new Date() },
    });
  }
}

console.log(
  `seeded: ${OWNER.email} (owner) and ${MEMBER.email} (member) of ${ORGANIZATION_ID}, ${INVITEE.email} (no organization)`,
);
