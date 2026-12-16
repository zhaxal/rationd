import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAdminEmails, isAdminEmail } from "../src/lib/admin";
import meHandler from "../src/pages/api/auth/me";
import overviewHandler from "../src/pages/api/admin/overview";
import { createTestUser, invokeHandler } from "./helpers";

describe("admin whitelist", () => {
  const original = process.env.ADMIN_EMAILS;

  beforeEach(() => {
    process.env.ADMIN_EMAILS = "Admin@Example.com, admin@example.com , second@example.com";
  });

  afterEach(() => {
    if (original === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = original;
  });

  it("fails closed when unset/empty and normalizes, trims, dedupes when set", () => {
    assert.deepEqual(getAdminEmails(), ["admin@example.com", "second@example.com"]);
    assert.equal(isAdminEmail("ADMIN@example.com"), true);
    assert.equal(isAdminEmail(" nobody@example.com "), false);
    assert.equal(isAdminEmail(null), false);
    assert.equal(isAdminEmail(undefined), false);
    assert.equal(isAdminEmail(""), false);

    delete process.env.ADMIN_EMAILS;
    assert.deepEqual(getAdminEmails(), []);
    process.env.ADMIN_EMAILS = "  ";
    assert.deepEqual(getAdminEmails(), []);
    process.env.ADMIN_EMAILS = ", ,";
    assert.deepEqual(getAdminEmails(), []);
  });

  it("enforces session-only admin access on /api/admin/overview", async () => {
    const admin = await createTestUser("admin@example.com");
    const member = await createTestUser("member@example.com");

    const unauth = await invokeHandler(overviewHandler, { method: "GET" });
    assert.equal(unauth.statusCode, 401);

    // Bearer API key alone must not unlock the admin endpoint.
    const bearer = await invokeHandler(overviewHandler, {
      method: "GET",
      headers: { authorization: `Bearer ${admin.apiKey}` },
    });
    assert.equal(bearer.statusCode, 401);

    const forbidden = await invokeHandler(overviewHandler, {
      method: "GET",
      headers: { cookie: member.cookie },
    });
    assert.equal(forbidden.statusCode, 403);

    const ok = await invokeHandler(overviewHandler, {
      method: "GET",
      headers: { cookie: admin.cookie },
    });
    assert.equal(ok.statusCode, 200);
    const body = ok.json<{
      admin: { email: string };
      whitelist: string[];
      users: Array<{ email: string }>;
    }>();
    assert.equal(body.admin.email, "admin@example.com");
    assert.deepEqual(body.whitelist, ["admin@example.com", "second@example.com"]);
    assert.ok(body.users.some((u) => u.email === "admin@example.com"));
    assert.ok(body.users.some((u) => u.email === "member@example.com"));
  });

  it("reports isAdmin from /api/auth/me", async () => {
    process.env.ADMIN_EMAILS = "admin-me@example.com";
    const admin = await createTestUser("admin-me@example.com");
    const member = await createTestUser("member-me@example.com");

    const meAdmin = await invokeHandler(meHandler, {
      method: "GET",
      headers: { cookie: admin.cookie },
    });
    assert.equal(meAdmin.statusCode, 200);
    assert.equal(meAdmin.json<{ user: { isAdmin: boolean } }>().user.isAdmin, true);

    const meMember = await invokeHandler(meHandler, {
      method: "GET",
      headers: { cookie: member.cookie },
    });
    assert.equal(meMember.statusCode, 200);
    assert.equal(meMember.json<{ user: { isAdmin: boolean } }>().user.isAdmin, false);
  });
});
