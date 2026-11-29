import "./testEnv";
import request from "supertest";
import app from "../app";
import { startTestDb, stopTestDb } from "./helpers/db";
import { createUserWithToken } from "./helpers/fixtures";
import { ClientModel } from "../models/Client";

beforeAll(async () => {
  await startTestDb();
}, 120_000);
afterAll(async () => {
  await stopTestDb();
});
afterEach(async () => {
  await ClientModel.deleteMany({});
});

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const get = (token: string, url: string) =>
  request(app).get(`/api${url}`).set(auth(token));
const names = (res: request.Response) =>
  res.body.data.clients.map((c: any) => c.name).sort();

const setup = async () => {
  const ceo = await createUserWithToken("ceo");
  const mandu = await createUserWithToken("sales_person", { name: "Mandu" });
  const zed = await createUserWithToken("sales_person", { name: "Zed" });
  const ann = await createUserWithToken("accountant", { name: "Ann" });
  const won = (name: string, extra: Record<string, unknown>) =>
    ClientModel.create({
      name,
      createdBy: ceo.user._id,
      isSalesLead: true,
      salesStage: "won",
      ...extra,
    });
  return { ceo, mandu, zed, ann, won };
};

describe("clients waiting for an accountant", () => {
  it("counts won clients per sales person, leaving out ones that have an accountant", async () => {
    const { ceo, mandu, zed, ann, won } = await setup();
    await won("Waiting 1", { assignedTo: [mandu.user._id] });
    await won("Waiting 2", { assignedTo: [mandu.user._id] });
    await won("Waiting Z", { assignedTo: [zed.user._id] });
    await won("Served", {
      assignedTo: [ann.user._id],
      allocatedAccountant: ann.user._id,
    });
    // a prospect is not a won client
    await ClientModel.create({
      name: "Prospect",
      createdBy: ceo.user._id,
      isSalesLead: true,
      salesStage: "in_discussion",
      assignedTo: [mandu.user._id],
    });

    const res = await get(ceo.token, "/clients/awaiting-by-sales");
    expect(res.status).toBe(200);
    const by = Object.fromEntries(
      res.body.data.groups.map((g: any) => [g.user.name, g.total]),
    );
    expect(by).toEqual({ Mandu: 2, Zed: 1 });
    expect(res.body.data.total).toBe(3);
  });

  it("lists one sales person's waiting clients with ?awaiting=<id>", async () => {
    const { ceo, mandu, zed, won } = await setup();
    await won("M1", { assignedTo: [mandu.user._id] });
    await won("Z1", { assignedTo: [zed.user._id] });
    const res = await get(ceo.token, `/clients?awaiting=${mandu.user._id}`);
    expect(res.status).toBe(200);
    expect(names(res)).toEqual(["M1"]);
    expect(names(await get(ceo.token, "/clients?awaiting=all"))).toEqual([
      "M1",
      "Z1",
    ]);
  });

  it("?serving=assigned returns only won clients that have an accountant", async () => {
    const { ceo, mandu, ann, won } = await setup();
    await won("Waiting", { assignedTo: [mandu.user._id] });
    await won("Served", {
      assignedTo: [ann.user._id],
      allocatedAccountant: ann.user._id,
    });
    const res = await get(ceo.token, "/clients?serving=assigned");
    expect(names(res)).toEqual(["Served"]);
  });

  it("is CEO-only", async () => {
    const { mandu } = await setup();
    expect((await get(mandu.token, "/clients/awaiting-by-sales")).status).toBe(403);
    expect((await get(mandu.token, "/clients?awaiting=all")).status).toBe(403);
  });
});