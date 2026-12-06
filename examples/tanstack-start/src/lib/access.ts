import { activityStatements } from "@byo-oss/activity";
import { createAccessControl } from "better-auth/plugins/access";
import {
  adminAc,
  defaultStatements,
  memberAc,
  ownerAc,
} from "better-auth/plugins/organization/access";

// Setup step 1: the activity statements go into the app's access control.
export const ac = createAccessControl({
  ...defaultStatements,
  ...activityStatements,
});

// Members read the feed. Admins and owners also read the audit log and export it.
export const roles = {
  owner: ac.newRole({
    ...ownerAc.statements,
    activity: ["read", "audit", "export"],
  }),
  admin: ac.newRole({
    ...adminAc.statements,
    activity: ["read", "audit", "export"],
  }),
  member: ac.newRole({ ...memberAc.statements, activity: ["read"] }),
};
