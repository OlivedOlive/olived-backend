// Runs against a real MySQL database, which it EMPTIES. Set TEST_DATABASE_URL to enable it.
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { hashPassword } from "../../src/modules/studio/auth/password.js";
import { loadConfig } from "../../src/config.js";
import { createDb, type Db } from "../../src/modules/studio/db.js";
import { handlers } from "../../src/modules/studio/jobs/handlers.js";
import { runNextJob } from "../../src/modules/studio/jobs/queue.js";

const url = process.env.TEST_DATABASE_URL;
const silent = { info() {}, warn() {}, error() {} };
const ORIGIN = "http://localhost:3100";
const colors = { primary: "#1c1a16", secondary: "#b08d57" };
/** The sales destination every design must name. */
const sales = { saleLocation: "Tunis", salesChannel: "Retail" };
/** Emails the Studio would have sent to the OLIVED inbox. */
const sentEmails: { subject: string; text: string; to?: string; replyTo?: { address: string } }[] = [];

describe.skipIf(!url)("API with MySQL", () => {
  let db: Db;
  let app: ReturnType<typeof createApp>;
  let config: ReturnType<typeof loadConfig>;
  let templateId: string;
  let marketId: string;

  const client = () => request.agent(app);

  async function signUp(email: string) {
    const agent = client();
    await agent
      .post("/api/studio/auth/register")
      .send({ name: "Sam", company: `Company ${email}`, email, password: "long enough password" })
      .expect(201);
    return agent;
  }

  const newDesign = (agent: ReturnType<typeof client>, fields: Record<string, string> = {}) =>
    agent
      .post("/api/studio/designs")
      .send({ name: "Spring", templateId, marketId, content: { fields: { ...sales, ...fields }, colors } })
      .expect(201);

  beforeAll(async () => {
    if (!new URL(url!).pathname.includes("test")) throw new Error("TEST_DATABASE_URL must name a test database");
    config = loadConfig({
      DATABASE_URL: url, FRONTEND_ORIGIN: ORIGIN, AUTH_RATE_LIMIT_MAX: "1000",
      STUDIO_FILES_DIR: path.join(tmpdir(), "olived-studio-test-files"),
    });
    db = createDb(url!);
    app = createApp({ config, db, store: { save: async () => {} }, mailer: { sendEnquiry: async () => false, send: async (email) => { sentEmails.push(email); return true; } }, log: silent });

    await db.auditLog.deleteMany();
    await db.job.deleteMany();
    await db.approval.deleteMany();
    await db.validationResult.deleteMany();
    await db.design.deleteMany();
    await db.user.deleteMany();
    await db.organization.deleteMany();
    await db.packagingTemplate.deleteMany();
    await db.productVariant.deleteMany();
    await db.product.deleteMany();
    await db.ruleSet.deleteMany();
    await db.market.deleteMany();

    const market = await db.market.create({ data: { code: "CA", name: "Canada", languages: ["en", "fr"] } });
    marketId = market.id;
    await db.ruleSet.create({
      data: {
        marketId,
        version: 1,
        status: "PUBLISHED",
        rules: { requiredFields: [{ key: "brandName", label: "Brand name" }] },
      },
    });
    const product = await db.product.create({
      data: {
        slug: "oil",
        name: "Oil",
        variants: {
          create: {
            sku: "OIL-500",
            name: "500 ml",
            volumeMl: 500,
            templates: { create: { kind: "BOTTLE_LABEL", name: "Label", widthMm: 120, heightMm: 90, zones: {} } },
          },
        },
      },
      include: { variants: { include: { templates: true } } },
    });
    templateId = product.variants[0]!.templates[0]!.id;
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("reports health", async () => {
    await request(app).get("/api/studio/health").expect(200, { status: "ok" });
  });

  it("signs up, logs out and logs back in", async () => {
    const agent = await signUp("a@example.com");
    const me = await agent.get("/api/studio/auth/me").expect(200);
    expect(me.body.role).toBe("CLIENT_ADMIN");
    expect(JSON.stringify(me.body)).not.toContain("passwordHash");

    await agent.post("/api/studio/auth/logout").expect(200);
    await agent.get("/api/studio/auth/me").expect(401);

    await agent.post("/api/studio/auth/login").send({ email: "A@example.com", password: "nope" }).expect(401);
    await agent.post("/api/studio/auth/login").send({ email: "A@example.com", password: "long enough password" }).expect(200);
    await agent.get("/api/studio/auth/me").expect(200);
  });

  it("keeps a login across server restarts and renews it while it is used", async () => {
    const agent = await signUp("stay@example.com");
    const { id: userId } = (await agent.get("/api/studio/auth/me").expect(200)).body.user;
    await db.session.deleteMany({ where: { userId } });
    const login = await request(app)
      .post("/api/studio/auth/login")
      .send({ email: "stay@example.com", password: "long enough password" })
      .expect(200);
    const cookie = String(login.headers["set-cookie"]).split(";")[0]!;

    // A new app on the same database, as after a restart: still logged in, nothing renewed yet.
    const restarted = createApp({ config, db, store: { save: async () => {} }, mailer: { sendEnquiry: async () => false }, log: silent });
    const fresh = await request(restarted).get("/api/studio/auth/me").set("Cookie", cookie).expect(200);
    expect(fresh.headers["set-cookie"]).toBeUndefined();

    // Past half its life, the next request pushes the expiry back to the full length.
    const soon = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await db.session.updateMany({ where: { userId }, data: { expiresAt: soon } });
    const renewed = await request(restarted).get("/api/studio/auth/me").set("Cookie", cookie).expect(200);
    expect(String(renewed.headers["set-cookie"])).toContain("olived_studio_session=");
    const session = await db.session.findFirstOrThrow({ where: { userId } });
    expect(session.expiresAt.getTime()).toBeGreaterThan(Date.now() + (config.SESSION_DAYS - 1) * 24 * 60 * 60 * 1000);
  });

  it("locks one account after repeated wrong passwords, without affecting others", async () => {
    await signUp("locked@example.com");
    await signUp("unlocked@example.com");
    const tryLogin = (email: string, password: string) =>
      request(app).post("/api/studio/auth/login").send({ email, password });

    for (let i = 0; i < config.LOGIN_MAX_FAILURES; i++) await tryLogin("locked@example.com", "wrong").expect(401);
    // Even the right password is refused now, and the lockout message says why.
    const locked = await tryLogin("LOCKED@example.com", "long enough password").expect(429);
    expect(locked.body.error).toMatch(/wait 15 minutes/);

    await tryLogin("unlocked@example.com", "long enough password").expect(200);
  });

  it("refuses a common password, or one with the person's name", async () => {
    const base = { name: "Leila Trabelsi", company: "Leila Co", email: "leila@example.com" };
    const common = await client().post("/api/studio/auth/register").send({ ...base, password: "password123" }).expect(400);
    expect(common.body.fields.password).toMatch(/common/);
    const named = await client().post("/api/studio/auth/register").send({ ...base, password: "trabelsi-2026!" }).expect(400);
    expect(named.body.fields.password).toMatch(/name or email/);
  });

  it("refuses changes the browser marks as coming from another website", async () => {
    await request(app).post("/api/studio/auth/logout").set("Sec-Fetch-Site", "cross-site").expect(403);
  });

  it("refuses a duplicate email and a weak password", async () => {
    await signUp("dup@example.com");
    const body = { name: "S", company: "C", email: "dup@example.com", password: "long enough password" };
    await client().post("/api/studio/auth/register").send(body).expect(409);
    const weak = await client().post("/api/studio/auth/register").send({ ...body, email: "w@example.com", password: "short" });
    expect(weak.status).toBe(400);
    expect(weak.body.fields.password).toBeDefined();
  });

  it("sets a username, then logs in with it as well as with the email", async () => {
    const agent = await signUp("named@example.com");
    const saved = await agent.post("/api/studio/auth/profile").send({ name: "Sam Ben Ali", username: "Sam.Olive" }).expect(200);
    expect(saved.body.user).toMatchObject({ name: "Sam Ben Ali", username: "sam.olive" });

    await request(app).post("/api/studio/auth/login").send({ login: "SAM.OLIVE", password: "long enough password" }).expect(200);
    await request(app).post("/api/studio/auth/login").send({ login: "named@example.com", password: "long enough password" }).expect(200);
    const wrong = await request(app).post("/api/studio/auth/login").send({ login: "sam.olive", password: "nope" }).expect(401);
    expect(wrong.body.error).toMatch(/username/);

    // Taken by someone else, or not a valid username.
    const other = await signUp("other-name@example.com");
    const taken = await other.post("/api/studio/auth/profile").send({ name: "Other", username: "sam.olive" }).expect(409);
    expect(taken.body.fields.username).toMatch(/taken/);
    const bad = await other.post("/api/studio/auth/profile").send({ name: "Other", username: "a@b" }).expect(400);
    expect(bad.body.fields.username).toBeDefined();

    // Clearing it leaves only the email to log in with.
    await agent.post("/api/studio/auth/profile").send({ name: "Sam", username: "" }).expect(200);
    await request(app).post("/api/studio/auth/login").send({ login: "sam.olive", password: "long enough password" }).expect(401);
  });

  it("saves the company's business details, for its admin only", async () => {
    const agent = await signUp("biz@example.com");
    const details = {
      name: "Oliva Trading", legalName: "Oliva Trading GmbH", businessType: "IMPORTER", taxId: "DE123456789",
      address: "Hafenstraße 1", city: "Hamburg", postalCode: "20457", country: "de", phone: "+49 40 123456", website: "www.oliva.example",
    };
    const saved = await agent.post("/api/studio/auth/company").send(details).expect(200);
    expect(saved.body.organization).toMatchObject({ ...details, country: "DE" });
    const me = await agent.get("/api/studio/auth/me").expect(200);
    expect(me.body.organization).toMatchObject({ name: "Oliva Trading", city: "Hamburg", businessType: "IMPORTER" });

    const bad = await agent.post("/api/studio/auth/company").send({ ...details, businessType: "PIRATE", phone: "call me" }).expect(400);
    expect(Object.keys(bad.body.fields)).toEqual(expect.arrayContaining(["businessType", "phone"]));

    // A member of the company can see the details but not change them.
    const { id: userId } = me.body.user;
    await db.membership.updateMany({ where: { userId }, data: { role: "CLIENT_MEMBER" } });
    await agent.post("/api/studio/auth/company").send(details).expect(403);
  });

  it("uploads a profile picture that only the company and OLIVED can see", async () => {
    const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
    const agent = await signUp("face@example.com");
    const up = await agent.post("/api/studio/profile/avatar").set("Content-Type", "image/png").send(png).expect(201);
    expect(up.body.avatarUrl).toMatch(/^\/api\/studio\/profile\/avatar\/\w+\?v=/);
    const me = await agent.get("/api/studio/auth/me").expect(200);
    expect(me.body.user.avatarUrl).toBe(up.body.avatarUrl);
    const file = await agent.get(up.body.avatarUrl).expect(200);
    expect(file.headers["content-type"]).toBe("image/png");

    // Another company cannot load it; an SVG or a file pretending to be a PNG is refused.
    const stranger = await signUp("stranger@example.com");
    await stranger.get(up.body.avatarUrl).expect(404);
    await agent.post("/api/studio/profile/avatar").set("Content-Type", "image/svg+xml").send("<svg></svg>").expect(400);
    await agent.post("/api/studio/profile/avatar").set("Content-Type", "image/png").send(Buffer.from("not a png")).expect(400);

    await agent.post("/api/studio/profile/avatar/delete").expect(200);
    expect((await agent.get("/api/studio/auth/me").expect(200)).body.user.avatarUrl).toBeNull();
    await agent.get(up.body.avatarUrl).expect(404);
  });

  it("sends a question to the OLIVED inbox, with a copy to the user", async () => {
    const agent = await signUp("help@example.com");
    const other = await signUp("help-other@example.com");
    const { body } = await newDesign(agent);
    const otherDesign = (await newDesign(other)).body.design.id;
    const before = sentEmails.length;

    const bad = await agent.post("/api/studio/support").send({ topic: "nope", subject: "x", message: "short" }).expect(400);
    expect(Object.keys(bad.body.fields)).toEqual(expect.arrayContaining(["topic", "subject", "message"]));
    // Another company's design cannot be named.
    await agent.post("/api/studio/support").send({ topic: "design", subject: "About it", message: "Is the logo big enough?", designId: otherDesign }).expect(400);

    await agent.post("/api/studio/support")
      .send({ topic: "barcode", subject: "Which GTIN?", message: "Where do I get the barcode number?", designId: body.design.id, page: "/studio/help" })
      .expect(201);
    const [toOlived, copy] = sentEmails.slice(before) as ((typeof sentEmails)[number] & { html: string })[];
    expect(toOlived).toMatchObject({ subject: "Studio question: Which GTIN? · Company help@example.com", replyTo: { address: "help@example.com" } });
    expect(toOlived!.to).toBeUndefined();
    expect(toOlived!.text).toContain("Barcode and GTIN");
    expect(toOlived!.text).toContain("Spring");
    expect(copy).toMatchObject({ to: "help@example.com", subject: "We received your question: Which GTIN?" });
    await request(app).post("/api/studio/support").send({ topic: "how", subject: "Hello", message: "Not logged in at all" }).expect(401);
  });

  it("stores only a hash of the session token", async () => {
    const res = await client().post("/api/studio/auth/login").send({ email: "a@example.com", password: "long enough password" });
    const token = /olived_studio_session=([^;]+)/.exec(res.headers["set-cookie"]![0]!)![1]!;
    expect(res.headers["set-cookie"]![0]).toMatch(/HttpOnly/);
    expect(res.headers["set-cookie"]![0]).toMatch(/SameSite=Lax/);
    expect(await db.session.count({ where: { tokenHash: token } })).toBe(0);
  });

  it("requires a login for the catalog and designs", async () => {
    await request(app).get("/api/studio/catalog/products").expect(401);
    await request(app).get("/api/studio/designs").expect(401);
  });

  it("blocks changes sent from another website", async () => {
    await request(app).post("/api/studio/auth/logout").set("Origin", "https://evil.example").expect(403);
  });

  it("only lists markets with published rules", async () => {
    await db.market.create({ data: { code: "XX", name: "No rules", languages: ["en"] } });
    const agent = await signUp("markets@example.com");
    const res = await agent.get("/api/studio/catalog/markets").expect(200);
    expect(res.body.markets.map((m: { code: string }) => m.code)).toEqual(["CA"]);
  });

  it("keeps each organization's designs private", async () => {
    const owner = await signUp("owner@example.com");
    const other = await signUp("other@example.com");
    const { body } = await newDesign(owner);
    const id = body.design.id;
    const content = { fields: {}, colors };

    await owner.get(`/api/studio/designs/${id}`).expect(200);
    await other.get(`/api/studio/designs/${id}`).expect(404);
    await other.post(`/api/studio/designs/${id}/versions`).send({ content }).expect(404);
    await other.post(`/api/studio/designs/${id}/submit`).expect(404);
    expect((await other.get("/api/studio/designs").expect(200)).body.designs).toEqual([]);

    // The owner's list carries the latest content, for the label picture on each card.
    const mine = (await owner.get("/api/studio/designs").expect(200)).body.designs;
    expect(mine).toHaveLength(1);
    expect(mine[0].versions).toHaveLength(1);
    expect(mine[0].versions[0].content.colors).toEqual(colors);
  });

  it("sends a design back when it fails the market checks", async () => {
    const agent = await signUp("fail@example.com");
    const { body } = await newDesign(agent);
    const emailsBefore = sentEmails.length;
    // The check runs at once: the answer already shows the design sent back, and no job is left.
    const submitted = await agent.post(`/api/studio/designs/${body.design.id}/submit`).expect(200);
    expect(submitted.body.design.status).toBe("CHANGES_REQUESTED");
    expect(await runNextJob(db, handlers)).toBe(false);

    const { design } = (await agent.get(`/api/studio/designs/${body.design.id}`).expect(200)).body;
    expect(design.status).toBe("CHANGES_REQUESTED");
    expect(design.versions[0].validationResults[0].issues).toEqual([
      { field: "brandName", message: "Brand name is required for this market.", say: { id: "required" } },
    ]);
    // The company is told in the Studio; the OLIVED team is not asked to review it.
    const { notifications } = (await agent.get("/api/studio/notifications").expect(200)).body;
    expect(notifications[0]).toMatchObject({ type: "design.check_failed", link: `/studio/designs/${body.design.id}?step=review` });
    expect(sentEmails.length).toBe(emailsBefore);
  });

  it("runs the whole flow from draft to approval", async () => {
    const agent = await signUp("flow@example.com");
    const { body } = await newDesign(agent);
    const id = body.design.id;

    const saved = await agent
      .post(`/api/studio/designs/${id}/versions`)
      .send({ content: { fields: { brandName: "Zeta", ...sales }, colors } })
      .expect(201);
    expect(saved.body.version.number).toBe(2);

    await agent.post(`/api/studio/designs/${id}/submit`).expect(200);
    await agent.post(`/api/studio/designs/${id}/versions`).send({ content: { fields: {}, colors } }).expect(409);
    await agent.post(`/api/studio/designs/${id}/submit`).expect(409);

    // A client cannot review, even their own design.
    await agent.get("/api/studio/review/designs").expect(403);
    await agent.post(`/api/studio/review/designs/${id}/decision`).send({ decision: "APPROVED" }).expect(403);

    await db.user.create({
      data: {
        email: "reviewer@example.com",
        name: "Reviewer",
        passwordHash: await hashPassword("long enough password"),
        memberships: { create: { role: "OLIVED_REVIEWER", organization: { create: { name: "OLIVED" } } } },
      },
    });
    const reviewer = client();
    await reviewer.post("/api/studio/auth/login").send({ email: "reviewer@example.com", password: "long enough password" }).expect(200);

    // The market check ran when the design was submitted, so it is ready for review.
    expect(await runNextJob(db, handlers)).toBe(false);
    const queue = (await reviewer.get("/api/studio/review/designs").expect(200)).body.designs;
    expect(queue.map((d: { id: string }) => d.id)).toEqual([id]);

    await reviewer.post(`/api/studio/review/designs/${id}/decision`).send({ decision: "APPROVED", comment: "Good" }).expect(200);
    await reviewer.post(`/api/studio/review/designs/${id}/decision`).send({ decision: "APPROVED" }).expect(409);

    expect((await agent.get(`/api/studio/designs/${id}`).expect(200)).body.design.status).toBe("APPROVED");
    expect(await db.auditLog.count({ where: { entityId: id } })).toBe(3);
  });

  it("shows the client why a reviewer asked for changes", async () => {
    const agent = await signUp("changes@example.com");
    const { body } = await newDesign(agent, { brandName: "Zeta" });
    const id = body.design.id;
    await agent.post(`/api/studio/designs/${id}/submit`).expect(200);
    await runNextJob(db, handlers);

    const reviewer = client();
    await reviewer.post("/api/studio/auth/login").send({ email: "reviewer@example.com", password: "long enough password" }).expect(200);
    const emailsBefore = sentEmails.length;
    await reviewer
      .post(`/api/studio/review/designs/${id}/decision`)
      .send({ decision: "CHANGES_REQUESTED", comment: "Logo too small" })
      .expect(200);

    // The client's people get an email too, to their own address, with the comment.
    expect(sentEmails.length).toBe(emailsBefore + 1);
    const email = sentEmails.at(-1)! as (typeof sentEmails)[number] & { html: string };
    expect(email.to).toBe("changes@example.com");
    expect(email.subject).toBe("Changes requested: Spring");
    expect(email.text).toContain("Logo too small");
    expect(email.html).toContain("Logo too small");
    expect(email.text).toContain(`/studio/designs/${id}?step=review#messages`);

    const { design } = (await agent.get(`/api/studio/designs/${id}`).expect(200)).body;
    expect(design.status).toBe("CHANGES_REQUESTED");
    expect(design.versions[0].approvals).toEqual([{ decision: "CHANGES_REQUESTED", comment: "Logo too small" }]);

    const saved = await agent.post(`/api/studio/designs/${id}/versions`).send({ content: { fields: { brandName: "Zeta 2" }, colors } });
    expect(saved.status).toBe(201);
  });

  it("gives admins the dashboard overview and the organisations list, and nobody else", async () => {
    const buyer = await signUp("overview-buyer@example.com");
    await request(app).get("/api/studio/admin/overview").expect(401);
    await buyer.get("/api/studio/admin/overview").expect(403);
    await buyer.get("/api/studio/admin/organizations").expect(403);

    await db.user.create({
      data: {
        email: "overview-admin@example.com",
        name: "Overview Admin",
        passwordHash: await hashPassword("long enough password"),
        memberships: { create: { role: "OLIVED_ADMIN", organization: { create: { name: "OLIVED" } } } },
      },
    });
    const admin = client();
    await admin.post("/api/studio/auth/login")
      .send({ email: "overview-admin@example.com", password: "long enough password" }).expect(200);

    const overview = (await admin.get("/api/studio/admin/overview").expect(200)).body;
    expect(overview.users.total).toBeGreaterThanOrEqual(2);
    expect(overview.users.staff).toBeGreaterThanOrEqual(1);
    expect(Object.keys(overview.designs.byStatus)).toEqual(["DRAFT", "SUBMITTED", "CHANGES_REQUESTED", "APPROVED"]);
    expect(overview.system.jobs).toHaveProperty("FAILED");
    expect(typeof overview.system.databaseMs).toBe("number");
    expect(Array.isArray(overview.system.markets)).toBe(true);
    expect(overview.system.markets.every((m: { ruleVersion: unknown; rules?: unknown }) => !("rules" in m))).toBe(true);

    const found = (await admin.get("/api/studio/admin/organizations?q=overview-buyer").expect(200)).body;
    expect(found.total).toBe(1);
    expect(found.organizations[0]).toMatchObject({
      name: "Company overview-buyer@example.com",
      _count: { memberships: 1, designs: 0, brandAssets: 0 },
      designStatus: { DRAFT: 0, SUBMITTED: 0, CHANGES_REQUESTED: 0, APPROVED: 0 },
    });
    expect(found.organizations[0].memberships[0].user.email).toBe("overview-buyer@example.com");
    await admin.get("/api/studio/admin/organizations?take=500").expect(400);

    // The design list filters by text, market and sort order.
    const none = (await admin.get("/api/studio/admin/designs?q=no-such-design-anywhere").expect(200)).body;
    expect(none.total).toBe(0);
    const byBuyer = (await admin.get("/api/studio/admin/designs?q=overview-buyer&sort=name").expect(200)).body;
    expect(byBuyer.designs.every((d: { organization: { name: string } }) => d.organization.name.includes("overview-buyer"))).toBe(true);
    await admin.get("/api/studio/admin/designs?market=de&sort=oldest").expect(200);
    await admin.get("/api/studio/admin/designs?sort=sideways").expect(400);
    await admin.get("/api/studio/admin/designs?market=not%20a%20code").expect(400);

    // One design, from any organisation, for the admin's detail page.
    const { body: created } = await newDesign(buyer);
    const one = (await admin.get(`/api/studio/admin/designs/${created.design.id}`).expect(200)).body.design;
    expect(one).toMatchObject({ id: created.design.id, organization: { name: "Company overview-buyer@example.com" } });
    expect(one.versions).toHaveLength(1);
    await admin.get("/api/studio/admin/designs/no-such-design").expect(404);
    await buyer.get(`/api/studio/admin/designs/${created.design.id}`).expect(403);
  });

  it("restricts the admin dashboard and records decisions for the checked version", async () => {
    const buyer = await signUp("admin-flow-buyer@example.com");
    const { body } = await newDesign(buyer, { brandName: "Zeta" });
    const { id } = body.design;
    const path = `/api/studio/admin/designs/${id}/decision`;
    const validatePath = `/api/studio/admin/designs/${id}/validate`;
    await buyer.post(`/api/studio/designs/${id}/submit`).expect(200);
    await request(app).get("/api/studio/admin/designs").expect(401);
    await buyer.get("/api/studio/admin/designs").expect(403);
    await buyer.post(path).send({ decision: "APPROVED" }).expect(403);
    await buyer.post(validatePath).send({ versionId: "anything" }).expect(403);

    await db.user.create({
      data: {
        email: "dashboard-admin@example.com",
        name: "Dashboard Admin",
        passwordHash: await hashPassword("long enough password"),
        memberships: { create: { role: "OLIVED_ADMIN", organization: { create: { name: "OLIVED" } } } },
      },
    });
    const admin = client();
    await admin.post("/api/studio/auth/login")
      .send({ email: "dashboard-admin@example.com", password: "long enough password" }).expect(200);

    const pending = (await admin.get("/api/studio/admin/designs").expect(200)).body.designs;
    const version = pending.find((design: { id: string }) => design.id === id).versions[0];
    // Checked when it was submitted; the dashboard's button reports the stored result.
    expect(version.validationResults[0].passed).toBe(true);
    await admin.post(validatePath).send({ versionId: "outdated" }).expect(409);
    await admin.post(validatePath).send({ versionId: version.id }).expect(200, { passed: true });
    await admin.post(path).send({ decision: "APPROVED", versionId: "old-version" }).expect(409);
    await admin.post(path).send({ decision: "CHANGES_REQUESTED", versionId: version.id }).expect(400);
    await admin.post(path).send({ decision: "APPROVED", versionId: version.id, comment: "Ready for production review." }).expect(200);

    const { design } = (await buyer.get(`/api/studio/designs/${id}`).expect(200)).body;
    expect(design.status).toBe("APPROVED");
    expect(design.versions[0].approvals).toEqual([{ decision: "APPROVED", comment: "Ready for production review." }]);

    // The client is told in the Studio, with the team's message.
    const { notifications } = (await buyer.get("/api/studio/notifications").expect(200)).body;
    expect(notifications[0]).toMatchObject({ type: "design.approved", body: "Ready for production review.", link: `/studio/designs/${id}?step=review#messages` });
  });

  it("sets a new password with a code sent by email", async () => {
    const before = sentEmails.length;
    await client().post("/api/studio/auth/forgot").send({ email: "nobody-here@example.com" }).expect(200, { success: true });
    expect(sentEmails.length).toBe(before);

    const oldLogin = await signUp("reset-user@example.com");
    await oldLogin.get("/api/studio/auth/me").expect(200);
    await client().post("/api/studio/auth/forgot").send({ email: "Reset-User@example.com" }).expect(200, { success: true });
    const email = sentEmails.at(-1)!;
    expect(email.to).toBe("reset-user@example.com");
    const code = email.subject.match(/\d{6}/)![0];
    expect(email.text).toContain(code);

    const fresh = client();
    const wrong = code === "000000" ? "111111" : "000000";
    await fresh.post("/api/studio/auth/reset").send({ email: "reset-user@example.com", code: wrong, password: "a brand new passphrase" }).expect(400);
    await fresh.post("/api/studio/auth/reset").send({ email: "reset-user@example.com", code, password: "short" }).expect(400);
    await fresh.post("/api/studio/auth/reset").send({ email: "reset-user@example.com", code, password: "a brand new passphrase" }).expect(200);

    // Logged in with the new password; every earlier login is closed; the old password no longer works.
    await fresh.get("/api/studio/auth/me").expect(200);
    await oldLogin.get("/api/studio/auth/me").expect(401);
    await client().post("/api/studio/auth/login").send({ email: "reset-user@example.com", password: "long enough password" }).expect(401);
    await client().post("/api/studio/auth/login").send({ email: "reset-user@example.com", password: "a brand new passphrase" }).expect(200);

    // A code works once.
    await client().post("/api/studio/auth/reset").send({ email: "reset-user@example.com", code, password: "another new passphrase" }).expect(400);

    // Five wrong codes end a code, even the right one afterwards.
    await client().post("/api/studio/auth/forgot").send({ email: "reset-user@example.com" }).expect(200);
    const second = sentEmails.at(-1)!.subject.match(/\d{6}/)![0];
    const miss = second === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) {
      await client().post("/api/studio/auth/reset").send({ email: "reset-user@example.com", code: miss, password: "another new passphrase" }).expect(400);
    }
    await client().post("/api/studio/auth/reset").send({ email: "reset-user@example.com", code: second, password: "another new passphrase" }).expect(400);

    // Changing the password while logged in needs the current one.
    await fresh.post("/api/studio/auth/password").send({ current: "not the password", password: "third new passphrase" })
      .expect(400).expect((res) => expect(res.body.fields.current).toBeTruthy());
    await fresh.post("/api/studio/auth/password").send({ current: "a brand new passphrase", password: "third new passphrase" }).expect(200);
    await fresh.get("/api/studio/auth/me").expect(200);
    await client().post("/api/studio/auth/login").send({ email: "reset-user@example.com", password: "third new passphrase" }).expect(200);
    await client().post("/api/studio/auth/password").send({ current: "x", password: "third new passphrase" }).expect(401);
  });

  it("tells OLIVED about a new design in the Studio and by email, and keeps a conversation", async () => {
    await db.user.create({
      data: {
        email: "inbox-admin@example.com", name: "Inbox Admin", passwordHash: await hashPassword("long enough password"),
        memberships: { create: { role: "OLIVED_ADMIN", organization: { create: { name: "OLIVED" } } } },
      },
    });
    const admin = client();
    await admin.post("/api/studio/auth/login").send({ email: "inbox-admin@example.com", password: "long enough password" }).expect(200);
    const buyer = await signUp("notify-buyer@example.com");
    const stranger = await signUp("notify-stranger@example.com");
    const { body } = await newDesign(buyer);
    const id = body.design.id;
    await buyer.post(`/api/studio/designs/${id}/versions`).send({ content: { fields: { ...sales, brandName: "Zeta", barcode: "6191234567897" }, colors } }).expect(201);
    // The page sends the flat label just before submitting; the sender has a username and a picture.
    const jpeg = Buffer.from("ffd8ffe000104a46494600", "hex");
    await stranger.post(`/api/studio/designs/${id}/preview`).set("Content-Type", "image/jpeg").send(jpeg).expect(404);
    await buyer.post(`/api/studio/designs/${id}/preview`).set("Content-Type", "image/jpeg").send(Buffer.from("not a jpeg")).expect(400);
    await buyer.post(`/api/studio/designs/${id}/preview`).set("Content-Type", "image/jpeg").send(jpeg).expect(201);
    await buyer.post("/api/studio/auth/profile").send({ name: "Sam", username: "sam.buyer" }).expect(200);
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    await buyer.post("/api/studio/profile/avatar").set("Content-Type", "image/png").send(png).expect(201);
    const emailsBefore = sentEmails.length;
    await buyer.post(`/api/studio/designs/${id}/submit`).expect(200);

    // Every OLIVED admin gets a notification that opens the design.
    const inbox = (await admin.get("/api/studio/notifications").expect(200)).body;
    expect(inbox.unread).toBeGreaterThanOrEqual(1);
    expect(inbox.notifications[0]).toMatchObject({ type: "design.submitted", link: `/studio/admin/designs/${id}` });
    expect(inbox.notifications[0].title).toContain("Spring");

    // And the OLIVED inbox gets one email with the details, answering to the client.
    expect(sentEmails.length).toBe(emailsBefore + 1);
    const email = sentEmails.at(-1)!;
    expect(email.subject).toContain("Spring");
    expect(email.text).toContain("Company notify-buyer@example.com");
    expect(email.text).toContain("6191234567897");
    expect(email.text).toContain(`/studio/admin/designs/${id}`);
    expect(email.replyTo?.address).toBe("notify-buyer@example.com");
    expect(email.text).toContain("Sam (@sam.buyer)");
    const withPictures = email as typeof email & { html: string; attachments?: { cid: string; contentType: string }[] };
    expect(withPictures.attachments?.map((a) => [a.cid, a.contentType])).toEqual([
      ["sender-picture@olived", "image/png"],
      ["flat-label@olived", "image/jpeg"],
    ]);
    expect(withPictures.html).toContain("cid:flat-label@olived");
    expect(withPictures.html).toContain("@sam.buyer");

    // The conversation: the client writes, OLIVED answers, each side is told.
    await buyer.post(`/api/studio/designs/${id}/messages`).send({ body: "  " }).expect(400);
    await buyer.post(`/api/studio/designs/${id}/messages`).send({ body: "Can we use a darker green?" }).expect(201);
    // One email to the OLIVED inbox, answering to the client.
    expect(sentEmails.at(-1)).toMatchObject({ subject: "New message about Spring · Company notify-buyer@example.com", replyTo: { address: "notify-buyer@example.com" } });
    expect(sentEmails.at(-1)!.to).toBeUndefined();
    expect((await admin.get("/api/studio/notifications").expect(200)).body.notifications[0])
      .toMatchObject({ type: "design.message", body: "Sam: Can we use a darker green?" });
    await admin.post(`/api/studio/admin/designs/${id}/messages`).send({ body: "Yes, any green above 4.5:1 contrast works." }).expect(201);
    // And the client's people get the reply by email.
    expect(sentEmails.at(-1)).toMatchObject({ to: "notify-buyer@example.com", subject: "OLIVED replied about Spring" });
    expect(sentEmails.at(-1)!.text).toContain("4.5:1 contrast");
    const thread = (await buyer.get(`/api/studio/designs/${id}/messages`).expect(200)).body.messages;
    expect(thread.map((m: { fromStaff: boolean; body: string }) => [m.fromStaff, m.body])).toEqual([
      [false, "Can we use a darker green?"],
      [true, "Yes, any green above 4.5:1 contrast works."],
    ]);
    const mine = (await buyer.get("/api/studio/notifications").expect(200)).body;
    expect(mine.notifications[0]).toMatchObject({ type: "design.message", link: `/studio/designs/${id}?step=review#messages` });
    expect(mine.unread).toBe(1);

    // Read marks, only on one's own notifications.
    await stranger.post("/api/studio/notifications/read").send({ ids: [mine.notifications[0].id] }).expect(200, { updated: 0 });
    await buyer.post("/api/studio/notifications/read").send({}).expect(200, { updated: 1 });
    expect((await buyer.get("/api/studio/notifications").expect(200)).body.unread).toBe(0);

    // Another company sees neither the conversation nor can write in it.
    await stranger.get(`/api/studio/designs/${id}/messages`).expect(404);
    await stranger.post(`/api/studio/designs/${id}/messages`).send({ body: "Hello" }).expect(404);
    await stranger.post(`/api/studio/admin/designs/${id}/messages`).send({ body: "Hello" }).expect(403);
    await request(app).get("/api/studio/notifications").expect(401);

    // Run the market check the submission queued, so no job is left for the tests after this one.
    await runNextJob(db, handlers);
    expect(await db.job.count({ where: { status: "PENDING" } })).toBe(0);
  });

  it("pages the admin lists and filters designs by status", async () => {
    const admin = client();
    await admin.post("/api/studio/auth/login")
      .send({ email: "dashboard-admin@example.com", password: "long enough password" }).expect(200);

    const all = (await admin.get("/api/studio/admin/designs").expect(200)).body;
    expect(all.total).toBeGreaterThan(1);
    const first = (await admin.get("/api/studio/admin/designs?take=1").expect(200)).body;
    expect(first.designs).toHaveLength(1);
    expect(first.total).toBe(all.total);
    const second = (await admin.get("/api/studio/admin/designs?take=1&skip=1").expect(200)).body;
    expect(second.designs[0].id).not.toBe(first.designs[0].id);

    const approved = (await admin.get("/api/studio/admin/designs?status=APPROVED").expect(200)).body;
    expect(approved.designs.length).toBeGreaterThan(0);
    expect(approved.designs.every((d: { status: string }) => d.status === "APPROVED")).toBe(true);

    await admin.get("/api/studio/admin/designs?status=LOST").expect(400);
    await admin.get("/api/studio/admin/designs?take=500").expect(400);

    const users = (await admin.get("/api/studio/admin/users?take=2").expect(200)).body;
    expect(users.users).toHaveLength(2);
    expect(users.total).toBeGreaterThan(2);
  });

  it("keeps each company's logo library private, and refuses unsafe files", async () => {
    // A 1 x 1 transparent PNG.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
    const owner = await signUp("logo-owner@example.com");
    const other = await signUp("logo-other@example.com");
    const upload = (agent: ReturnType<typeof client>, type: string, body: Buffer, name = "Logo%20%C3%A9t%C3%A9.png") =>
      agent.post("/api/studio/assets").set("Content-Type", type).set("X-File-Name", name).send(body);

    const created = await upload(owner, "image/png", png).expect(201);
    expect(created.body.asset).toMatchObject({ name: "Logo été.png", mimeType: "image/png", sizeBytes: png.length });
    const { url, id } = created.body.asset;
    expect((await owner.get("/api/studio/assets").expect(200)).body.assets.map((a: { id: string }) => a.id)).toEqual([id]);
    const file = await owner.get(url).expect(200);
    expect(file.headers["content-type"]).toBe("image/png");
    expect(file.headers["content-security-policy"]).toContain("sandbox");

    // Another company can neither list, read nor delete it.
    expect((await other.get("/api/studio/assets").expect(200)).body.assets).toEqual([]);
    await other.get(url).expect(404);
    await other.post(`${url}/delete`).expect(404);

    await upload(owner, "image/png", Buffer.from("not really a png")).expect(400);
    await upload(owner, "text/html", Buffer.from("<html>")).expect(400);
    const script = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect((await upload(owner, "image/svg+xml", script).expect(400)).body.error).toMatch(/scripts/);
    const handler = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="1" height="1"/></svg>');
    await upload(owner, "image/svg+xml", handler).expect(400);
    const plain = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#073b2f"/></svg>');
    await upload(owner, "image/svg+xml", plain, "mark.svg").expect(201);

    await owner.post(`${url}/delete`).expect(200);
    await owner.get(url).expect(404);
  });

  it("retries a failing job and gives up after the last attempt", async () => {
    const job = await db.job.create({ data: { type: "unknown", payload: {}, maxAttempts: 2 } });
    await runNextJob(db, handlers);
    const retry = await db.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(retry.status).toBe("PENDING");
    expect(retry.runAt.getTime()).toBeGreaterThan(Date.now());

    await db.job.update({ where: { id: job.id }, data: { runAt: new Date() } });
    await runNextJob(db, handlers);
    const failed = await db.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(failed.status).toBe("FAILED");
    expect(failed.lastError).toContain("No handler");
  });

  it("autosaves into the latest unsent version, and keeps every sent version as it was", async () => {
    const agent = await signUp("autosave@example.com");
    const { body } = await newDesign(agent, { brandName: "Zeta" });
    const id = body.design.id;
    const save = (brandName: string, autosave?: boolean) =>
      agent.post(`/api/studio/designs/${id}/versions`).send({ content: { fields: { ...sales, brandName }, colors }, autosave }).expect(201);

    // Version 1 is this person's and unsent, so autosaves update it.
    expect((await save("Zeta 1", true)).body.version.number).toBe(1);
    expect((await save("Zeta 2", true)).body.version.number).toBe(1);
    // A manual save starts a new version; the next autosave updates that one.
    expect((await save("Zeta 3")).body.version.number).toBe(2);
    expect((await save("Zeta 4", true)).body.version.number).toBe(2);
    const latest = (await agent.get(`/api/studio/designs/${id}`).expect(200)).body.design.versions[0];
    expect(latest.content.fields.brandName).toBe("Zeta 4");

    // Once checked, a version is never changed: sent back, the next autosave makes a new one.
    await agent.post(`/api/studio/designs/${id}/versions`).send({ content: { fields: {}, colors } }).expect(201);
    await agent.post(`/api/studio/designs/${id}/submit`).expect(200);
    const after = (await save("Zeta 5", true)).body.version.number;
    expect(after).toBe(4);
    expect((await db.designVersion.findFirstOrThrow({ where: { designId: id, number: 3 } })).content).toEqual({ fields: {}, colors });
  });

  it("lets a company delete its drafts and copy any of its designs", async () => {
    const owner = await signUp("copy-owner@example.com");
    const stranger = await signUp("copy-stranger@example.com");
    const { body } = await newDesign(owner, { brandName: "Zeta" });
    const id = body.design.id;

    // A copy is a new draft with the latest content, on the same packaging and market.
    await stranger.post(`/api/studio/designs/${id}/copy`).send({}).expect(404);
    const copied = (await owner.post(`/api/studio/designs/${id}/copy`).send({}).expect(201)).body.design;
    expect(copied).toMatchObject({ name: "Spring (copy)", status: "DRAFT", templateId, marketId });
    const copy = (await owner.get(`/api/studio/designs/${copied.id}`).expect(200)).body.design;
    expect(copy.versions[0].content.fields.brandName).toBe("Zeta");
    const named = (await owner.post(`/api/studio/designs/${id}/copy`).send({ name: "Spring 1 L" }).expect(201)).body.design;
    expect(named.name).toBe("Spring 1 L");

    // Drafts can be deleted, by their company only; a design waiting for review cannot.
    await stranger.post(`/api/studio/designs/${copied.id}/delete`).expect(404);
    await owner.post(`/api/studio/designs/${copied.id}/delete`).expect(200);
    await owner.get(`/api/studio/designs/${copied.id}`).expect(404);
    await owner.post(`/api/studio/designs/${id}/submit`).expect(200);
    await owner.post(`/api/studio/designs/${id}/delete`).expect(409);
    // A submitted design can still be copied, to start the next one.
    await owner.post(`/api/studio/designs/${id}/copy`).send({}).expect(201);
    expect(await db.auditLog.count({ where: { action: "design.deleted", entityId: copied.id } })).toBe(1);
  });

  it("lets a company's admin invite colleagues, change their role and remove them", async () => {
    const boss = await signUp("team-boss@example.com");
    const other = await signUp("team-other@example.com");
    const before = sentEmails.length;

    await other.post("/api/studio/team/invitations").send({ email: "team-boss@example.com" }).expect(409);
    const invited = await boss.post("/api/studio/team/invitations").send({ email: "New.Person@Example.com" }).expect(201);
    expect(invited.body.emailed).toBe(true);
    expect(invited.body.link).toBeUndefined();
    expect(sentEmails.length).toBe(before + 1);
    const email = sentEmails.at(-1)!;
    expect(email.to).toBe("new.person@example.com");
    const token = /\/studio\/join\?token=([\w-]+)/.exec(email.text)?.[1];
    expect(token).toBeTruthy();
    // Only a hash of the token is stored.
    expect(JSON.stringify(await db.invitation.findMany())).not.toContain(token!);

    const team = (await boss.get("/api/studio/team").expect(200)).body;
    expect(team.canManage).toBe(true);
    expect(team.members.map((m: { email: string; role: string }) => [m.email, m.role])).toEqual([["team-boss@example.com", "CLIENT_ADMIN"]]);
    expect(team.invitations.map((i: { email: string }) => i.email)).toEqual(["new.person@example.com"]);

    // The link shows the company, then makes the account and logs in, once.
    const guest = client();
    await guest.post("/api/studio/invitations/open").send({ token: "x".repeat(43) }).expect(404);
    const opened = (await guest.post("/api/studio/invitations/open").send({ token }).expect(200)).body;
    expect(opened).toMatchObject({ email: "new.person@example.com", company: "Company team-boss@example.com", role: "CLIENT_MEMBER", existingAccount: false });
    await guest.post("/api/studio/invitations/accept").send({ token, name: "", password: "short" }).expect(400);
    await guest.post("/api/studio/invitations/accept").send({ token, name: "Nora", password: "long enough password" }).expect(201);
    await client().post("/api/studio/invitations/accept").send({ token, name: "Nora", password: "long enough password" }).expect(404);
    const me = (await guest.get("/api/studio/auth/me").expect(200)).body;
    expect(me).toMatchObject({ role: "CLIENT_MEMBER", organization: { name: "Company team-boss@example.com" } });

    // Members see the team but cannot manage it; they share the company's designs.
    const seen = (await guest.get("/api/studio/team").expect(200)).body;
    expect(seen).toMatchObject({ canManage: false, invitations: [] });
    await guest.post("/api/studio/team/invitations").send({ email: "x@example.com" }).expect(403);
    const { body } = await newDesign(boss);
    await guest.get(`/api/studio/designs/${body.design.id}`).expect(200);

    const nora = seen.members.find((m: { email: string }) => m.email === "new.person@example.com").id;
    const bossId = seen.members.find((m: { email: string }) => m.email === "team-boss@example.com").id;
    await boss.post(`/api/studio/team/members/${bossId}/role`).send({ role: "CLIENT_MEMBER" }).expect(409);
    await other.post(`/api/studio/team/members/${nora}/role`).send({ role: "CLIENT_ADMIN" }).expect(404);
    await boss.post(`/api/studio/team/members/${nora}/role`).send({ role: "CLIENT_ADMIN" }).expect(200);
    expect((await guest.get("/api/studio/auth/me").expect(200)).body.role).toBe("CLIENT_ADMIN");
    await boss.post(`/api/studio/team/members/${nora}/role`).send({ role: "CLIENT_MEMBER" }).expect(200);

    // Removed: the logins end, logging in again is refused, and a new invitation brings them back.
    await boss.post(`/api/studio/team/members/${bossId}/remove`).expect(409);
    await boss.post(`/api/studio/team/members/${nora}/remove`).expect(200);
    await guest.get("/api/studio/auth/me").expect(401);
    await client().post("/api/studio/auth/login").send({ login: "new.person@example.com", password: "long enough password" }).expect(403);
    await boss.post("/api/studio/team/invitations").send({ email: "new.person@example.com" }).expect(201);
    const again = /\/studio\/join\?token=([\w-]+)/.exec(sentEmails.at(-1)!.text)?.[1];
    const back = client();
    expect((await back.post("/api/studio/invitations/open").send({ token: again }).expect(200)).body.existingAccount).toBe(true);
    await back.post("/api/studio/invitations/accept").send({ token: again, password: "wrong password!!" }).expect(400);
    await back.post("/api/studio/invitations/accept").send({ token: again, password: "long enough password" }).expect(201);
    await back.get("/api/studio/auth/me").expect(200);

    // An invitation can be cancelled before it is used.
    const pending = (await boss.post("/api/studio/team/invitations").send({ email: "later@example.com", role: "CLIENT_ADMIN" }).expect(201)).body.invitation;
    await other.post(`/api/studio/team/invitations/${pending.id}/delete`).expect(404);
    await boss.post(`/api/studio/team/invitations/${pending.id}/delete`).expect(200);
    expect((await boss.get("/api/studio/team").expect(200)).body.invitations).toEqual([]);
  });

  it("keeps website enquiries in the database for OLIVED admins", async () => {
    const { createDbStore } = await import("../../src/modules/enquiries/storage.js");
    const fallback: string[] = [];
    const store = createDbStore(db, { save: async (e) => { fallback.push(e.id); } });
    await db.enquiry.deleteMany();
    const enquiry = {
      id: "6f1c2b9e-0000-4000-8000-000000000001", receivedAt: new Date().toISOString(), source: "contact" as const,
      fullName: "Ana Buyer", company: "Fine Foods", email: "ana@example.com", phone: "", country: "Germany",
      interests: ["packaged" as const], volume: "", oilCategory: "", organicPreference: "", format: "", targetSpec: "", message: "Prices for 1 L tins?",
    };
    await store.save(enquiry);
    await store.markMailed!(enquiry.id);
    expect(fallback).toEqual([]);
    expect(await db.enquiry.findUniqueOrThrow({ where: { id: enquiry.id } })).toMatchObject({ company: "Fine Foods", mailed: true, handledAt: null });

    const admin = client();
    await admin.post("/api/studio/auth/login").send({ email: "dashboard-admin@example.com", password: "long enough password" }).expect(200);
    const buyer = await signUp("enquiry-buyer@example.com");
    await buyer.get("/api/studio/admin/enquiries").expect(403);
    const open = (await admin.get("/api/studio/admin/enquiries").expect(200)).body;
    expect(open).toMatchObject({ total: 1, open: 1 });
    expect(open.enquiries[0]).toMatchObject({ id: enquiry.id, fullName: "Ana Buyer" });
    expect(open.enquiries[0].ip).toBeUndefined();
    expect((await admin.get("/api/studio/admin/enquiries?q=nothing-like-this").expect(200)).body.total).toBe(0);

    await admin.post(`/api/studio/admin/enquiries/${enquiry.id}/handled`).send({ handled: true }).expect(200);
    expect((await admin.get("/api/studio/admin/enquiries").expect(200)).body).toMatchObject({ total: 0, open: 0 });
    expect((await admin.get("/api/studio/admin/enquiries?state=handled").expect(200)).body.total).toBe(1);
    await admin.post("/api/studio/admin/enquiries/missing/handled").send({ handled: true }).expect(404);
  });
});
