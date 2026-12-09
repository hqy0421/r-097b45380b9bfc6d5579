import assert from "node:assert/strict";
import { test } from "node:test";
import { Workbench } from "../desk/workbench.js";
import { envelope, intentFrom, readWire } from "../contract/wire.js";
import { ChildPort } from "../connection/child.js";
import { CueSheet } from "../rehearsal/cues.js";
import { WalkLibrary } from "../rehearsal/library.js";
import { SurfaceTrail } from "../delivery/trail.js";
import { compareRuns } from "../rehearsal/comparison.js";
import { compareArchived } from "../review/history.js";

const origin = "http://127.0.0.1:4173";
function store() {
  const data = new Map();
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value)
  };
}
function setup({ storage = store() } = {}) {
  let time = 10;
  const bench = new Workbench(origin, { storage, clock: () => time });
  const peers = {};
  for (const seat of ["studio", "guide"]) {
    const out = [];
    const peer = { postMessage: (packet, target) => out.push({ packet, target }) };
    const slot = bench.mount(seat, peer);
    peers[seat] = { peer, out, slot };
    assert.equal(out.at(-1).target, origin);
    const hello = envelope("hello", seat, slot.instance);
    assert.equal(bench.receive({ origin, source: peer, data: hello }).type, "ready");
  }
  function send(seat, id, action, value) {
    const { slot, peer } = peers[seat];
    const packet = envelope("intent", seat, slot.instance, { id, action, value });
    return bench.receive({ origin, source: peer, data: packet });
  }
  function drain(seat) {
    const { out, peer } = peers[seat];
    while (out.length) {
      const { packet } = out.shift();
      if (packet.kind !== "issue") continue;
      bench.receive({ origin, source: peer, data: intentFrom(packet) });
    }
    return bench.runner.latest(seat);
  }
  return { bench, peers, send, drain, advanceTime: value => { time += value; } };
}
test("限定枚举信封，额外展示字段拒收", () => {
  const input = envelope("intent", "studio", 1, { id: 3, action: "focus", value: "tide" });
  assert.deepEqual(readWire(input, ["intent"]), input);
  assert.equal(readWire({ ...input, label: "展签" }, ["intent"]), null);
  assert.equal(readWire({ ...input, value: "unknown-card" }, ["intent"]), null);
});
test("开席辨认真实窗口登记和本机来源", () => {
  const { bench, peers } = setup();
  const { slot, peer } = peers.studio;
  assert.equal(bench.registry.identify(origin, peer).instance, slot.instance);
  assert.equal(bench.registry.identify(origin, {}), null);
  assert.equal(bench.registry.identify("null", peer), null);
  bench.release("studio");
  assert.equal(bench.registry.identify(origin, peer), null);
});
test("讲解席拒收密度修改，另一席正常生效", () => {
  const { bench, send } = setup();
  assert.equal(send("guide", 1, "density", "close").ack.status, "denied");
  assert.equal(send("studio", 1, "density", "close").ack.status, "applied");
  assert.equal(bench.surfaces.read("guide").density, "roomy");
  assert.equal(bench.surfaces.read("studio").density, "close");
});
test("重送和编号冲突保留画面，区分原回执", () => {
  const { bench, send } = setup();
  const first = send("studio", 1, "focus", "tide").row;
  const repeat = send("studio", 1, "focus", "tide").row;
  const conflict = send("studio", 1, "focus", "stone").row;
  assert.equal(repeat.status, "duplicate");
  assert.equal(conflict.status, "collision");
  assert.equal(repeat.original, first.serial);
  assert.equal(conflict.original, first.serial);
  assert.equal(bench.surfaces.read("studio").revision, 1);
});
test("暂停时回执拒收，继续后允许第一次结算", () => {
  const { bench, send } = setup();
  assert.equal(bench.toggle("studio"), true);
  assert.equal(send("studio", 11, "section", "ridge").ack.status, "not-ready");
  assert.equal(bench.surfaces.read("studio").section, "coast");
  assert.equal(bench.toggle("studio"), true);
  assert.equal(send("studio", 11, "section", "ridge").ack.status, "applied");
});
test("换席重设交付页和画面，两席记录独立", () => {
  const { bench, peers, send } = setup();
  send("studio", 1, "section", "ridge");
  send("guide", 1, "section", "coast");
  const old = peers.studio.slot.instance;
  const next = bench.mount("studio", { postMessage() {} });
  assert.ok(next.instance > old);
  assert.equal(bench.registry.identify(origin, peers.studio.peer), null);
  assert.equal(bench.ledger.summary("studio", next.instance).used, 0);
  assert.equal(bench.surfaces.read("studio").section, "coast");
  assert.equal(bench.surfaces.read("guide").revision, 1);
});
test("焦点可见性和解说联动均在业务预览执行", () => {
  const { bench, send } = setup();
  assert.equal(send("studio", 1, "focus", "fern").ack.status, "invisible");
  send("studio", 3, "caption", "detail");
  const fold = send("studio", 5, "panel", "folded").row;
  assert.deepEqual(fold.changed, ["panel", "caption"]);
  assert.equal(fold.after.caption, "brief");
  assert.equal(send("studio", 7, "caption", "detail").ack.status, "panel-closed");
  assert.equal(bench.surfaces.read("studio").revision, 2);
});
test("子页只响应本席控制，重送保留交付编号", () => {
  const out = [];
  const parent = { postMessage: (packet, target) => out.push({ packet, target }) };
  const child = new ChildPort("studio", origin, parent, () => {});
  const bind = envelope("bind", "studio", 2);
  assert.equal(child.receive({ source: parent, origin, data: bind }), true);
  child.submit("focus", "tide");
  child.repeat(1);
  assert.deepEqual(out.map(item => item.packet.kind), ["hello", "intent", "intent"]);
  assert.deepEqual(out[1], out[2]);
});
test("山脊排练走完再封样和采用，刷新可读", () => {
  const storage = store();
  const { bench, drain } = setup({ storage });
  assert.equal(bench.capture("studio").ok, false);
  assert.equal(bench.start("studio", "mounting").ok, true);
  const run = drain("studio");
  assert.equal(run.state, "passed");
  assert.equal(run.results.length, 4);
  const sample = bench.capture("studio");
  assert.ok(sample.ok);
  assert.ok(bench.adopt("studio", sample.id).ok);
  const reloaded = new Workbench(origin, { storage });
  assert.equal(reloaded.shelf.reference("studio").id, sample.id);
  assert.equal(reloaded.shelf.reference("studio").surface.focus, "wind");
  assert.equal(bench.adopt("guide", sample.id).ok, false);
});
test("外观相同的旧样张仍需本席次证据才能采用", () => {
  const { bench, drain } = setup();
  bench.start("studio", "mounting");
  drain("studio");
  const sample = bench.capture("studio");
  bench.toggle("studio");
  assert.equal(bench.assessment("studio", sample.id).ok, false);
  bench.toggle("studio");
  assert.equal(bench.assessment("studio", sample.id).ok, true);
});
test("排练逾时停止，不消费下一步", () => {
  const { bench, advanceTime } = setup();
  assert.equal(bench.start("studio", "mounting").ok, true);
  advanceTime(5000);
  bench.runner.expire();
  assert.equal(bench.runner.latest("studio").state, "failed");
  assert.equal(bench.runner.latest("studio").results.length, 0);
});
test("走台单推演并经子页口执行拒收、联动和原号重送", () => {
  const { bench, drain } = setup();
  const sheet = new CueSheet("guide");
  const first = sheet.insert("density", "close");
  const copy = sheet.echo(first.key);
  assert.equal(sheet.shift(copy.key, -1).ok, false);
  assert.equal(sheet.remove(first.key).ok, false);
  sheet.insert("section", "coast");
  sheet.insert("focus", "tide");
  const surface = bench.surfaces.read("guide");
  const result = sheet.compile(surface);
  assert.equal(result.final.focus, "tide");
  assert.deepEqual(result.program.steps.map(step => step.status), ["denied", "duplicate", "applied", "applied"]);
  assert.ok(bench.runner.launch(result.program, bench.registry.read("guide"), surface).ok);
  const run = drain("guide");
  assert.equal(run.state, "passed");
  assert.equal(run.results[0].id, run.results[1].id);
});
test("沿革说明展区联动和字段回到初态", () => {
  const { bench, peers, send } = setup();
  send("studio", 1, "section", "ridge");
  send("studio", 3, "focus", "wind");
  send("studio", 5, "section", "coast");
  const slot = peers.studio.slot;
  const trail = new SurfaceTrail(slot, bench.ledger.originals("studio", slot.instance));
  assert.equal(trail.origins(1).find(item => item.field === "focus").source.direct, false);
  assert.equal(trail.between(0, 3).find(item => item.field === "section").returned, true);
  assert.equal(trail.impacts(1).fields.find(item => item.field === "focus").nextRevision, 2);
});
test("走台书库留存本席枚举，重载后为新起点推演", () => {
  const storage = store();
  const sheet = new CueSheet("studio");
  sheet.insert("focus", "stone");
  const library = new WalkLibrary(storage, () => 20);
  const result = library.save("studio", " 样单 ", sheet.contents());
  assert.ok(result.ok);
  assert.equal(library.save("studio", "样单", sheet.contents()).ok, false);
  const restored = new WalkLibrary(storage, () => 30);
  assert.equal(restored.open("guide", result.id), null);
  assert.ok(sheet.load(restored.open("studio", result.id).cues).ok);
  assert.equal(restored.list("studio")[0].steps, 1);
  assert.ok(restored.remove("studio", result.id).ok);
  assert.equal(restored.list("studio").length, 0);
});
test("同样讲解走位从新实例重复，可证实两场复现", () => {
  const { bench, peers, drain } = setup();
  assert.ok(bench.advance("studio").ok);
  const first = drain("studio");
  const { peer } = peers.studio;
  const slot = bench.mount("studio", peer);
  bench.receive({ origin, source: peer, data: envelope("hello", "studio", slot.instance) });
  assert.ok(bench.advance("studio").ok);
  const second = drain("studio");
  assert.equal(compareRuns(first, second).reproduced, true);
});
test("复排按原场初态和原走位使用新交付", () => {
  const { bench, peers, send, drain } = setup();
  bench.start("studio", "receipts");
  const first = drain("studio");
  assert.equal(first.state, "passed");
  send("studio", 1, "lighting", "amber");
  assert.equal(bench.replay("studio", first.id).ok, false);
  send("studio", 3, "lighting", "paper");
  assert.ok(bench.replay("studio", first.id).ok);
  const second = drain("studio");
  assert.equal(second.state, "passed");
  assert.equal(second.program.repeatOf, first.id);
  assert.notEqual(first.results[0].id, second.results[0].id);
  assert.equal(second.results[0].id, second.results[1].id);
  assert.equal(peers.studio.slot.instance, second.instance);
});
test("跨宿主页的引证编号偶然相同不会成为同一回执", () => {
  function sample() {
    const { bench, drain } = setup();
    bench.start("studio", "mounting");
    drain("studio");
    return bench.shelf.select(bench.capture("studio").id);
  }
  const left = sample();
  const right = { ...sample(), id: 2 };
  assert.equal(left.witnesses[0].serial, right.witnesses[0].serial);
  assert.equal(compareArchived(left, right).count.shared, 0);
  assert.equal(compareArchived(left, right).count.independent, 4);
});
test("双席交接：首步即发，交接组须双席确认且回执可乱序", () => {
  const { bench, peers, send, drain } = setup();
  assert.equal(bench.start("guide", "handoff").ok, true);
  // 讲解席首步立即下发，展陈席此时还没有任何交付
  assert.equal(peers.studio.out.some(item => item.packet.kind === "issue"), false);
  assert.equal(peers.guide.out.filter(item => item.packet.kind === "issue").length, 1);
  let run = bench.runner.latest("guide");
  assert.equal(run.state, "running");

  // 讲解席完成首步后，交接组同时向两席发件
  const firstIssue = peers.guide.out.find(item => item.packet.kind === "issue").packet;
  bench.receive({ origin, source: peers.guide.peer, data: intentFrom(firstIssue) });
  const studioIssue = peers.studio.out.find(item => item.packet.kind === "issue").packet;
  const guideJoin = peers.guide.out.find(item =>
    item.packet.kind === "issue" && item.packet.action === "section" &&
    item.packet.value === "ridge").packet;
  assert.deepEqual([studioIssue.seat, studioIssue.action], ["studio", "lighting"]);
  assert.equal(guideJoin.seat, "guide");

  // 讲解席先确认落位，展陈席尚未点选：仍在交接等候，后续讲解步不发
  bench.receive({ origin, source: peers.guide.peer, data: intentFrom(guideJoin) });
  run = bench.runner.latest("guide");
  assert.equal(run.state, "running");
  assert.equal(run.results.filter(Boolean).length, 2);
  assert.equal(bench.runner.latest("studio").results.filter(Boolean).length, 2);
  assert.equal(peers.guide.out.filter(item => item.packet.kind === "issue").length, 2);

  // 展陈席迟到的确认不影响结果，随后才发后续讲解步
  bench.receive({ origin, source: peers.studio.peer, data: intentFrom(studioIssue) });
  assert.equal(peers.guide.out.filter(item => item.packet.kind === "issue").length, 3);
  run = drain("guide");
  assert.equal(run.state, "passed");
  assert.equal(run.results.length, 4);
  assert.equal(bench.surfaces.read("studio").lighting, "amber");
  assert.deepEqual(
    [bench.surfaces.read("guide").section, bench.surfaces.read("guide").focus],
    ["ridge", "fern"]
  );
  assert.equal(bench.runner.active.size, 0);
  assert.equal(bench.runner.latest("studio").id, run.id);
});
test("一席重送只记重复回执，不能替另一席完成交接走位", () => {
  const { bench, peers, send, drain } = setup();
  bench.start("guide", "handoff");
  // 只放讲解席首步，使两席进入交接等候
  const firstIssue = peers.guide.out.find(item => item.packet.kind === "issue").packet;
  bench.receive({ origin, source: peers.guide.peer, data: intentFrom(firstIssue) });
  const studioIssue = studioJoinOf(peers);
  const guideJoin = peers.guide.out.find(item =>
    item.packet.kind === "issue" && item.packet.value === "ridge").packet;

  // 展陈席先完成自己的交接点选
  assert.equal(send("studio", studioIssue.id, studioIssue.action, studioIssue.value).ack.status, "applied");
  // 同号重送只是重复回执，不替仍在等待的讲解席完成落位
  assert.equal(send("studio", studioIssue.id, studioIssue.action, studioIssue.value).ack.status, "duplicate");
  let run = bench.runner.latest("studio");
  assert.equal(run.state, "running");
  assert.equal(run.results.some(item => item.id === guideJoin.id), false);
  // 讲解席重送自己的旧交付，同样不能完成展陈席一侧的走位
  assert.equal(send("guide", 2, "section", "coast").ack.status, "duplicate");
  assert.equal(bench.runner.latest("studio").state, "running");

  bench.receive({ origin, source: peers.guide.peer, data: intentFrom(guideJoin) });
  run = drain("guide");
  assert.equal(run.state, "passed");
});
test("任一席画面不符合该席约定，整场停演，他席已生效画面保持", () => {
  const { bench, peers, send } = setup();
  bench.start("guide", "handoff");
  const firstIssue = peers.guide.out.find(item => item.packet.kind === "issue").packet;
  bench.receive({ origin, source: peers.guide.peer, data: intentFrom(firstIssue) });
  const studioIssue = studioJoinOf(peers);
  // 子页先以另一交付号把光色落成琥珀；runner 的原交付再到只能记画面相同，
  // 回执结论与约定的 applied 不符
  send("studio", 9, "lighting", "amber");
  assert.equal(send("studio", studioIssue.id, "lighting", "amber").ack.status, "unchanged");
  const run = bench.runner.latest("studio");
  assert.equal(run.state, "failed");
  assert.equal(run.reason, "交付结论或展签画面与该步约定不同");
  assert.equal(bench.runner.active.size, 0);
  // 讲解席已完成的首步画面与展陈席已生效画面都不受停演影响
  assert.equal(bench.surfaces.read("guide").section, "coast");
  assert.equal(bench.surfaces.read("studio").lighting, "amber");
});
test("交接等候期间换席只终止该场，他席画面保持，新子页不接手旧等待", () => {
  const { bench, peers } = setup();
  bench.start("guide", "handoff");
  const firstIssue = peers.guide.out.find(item => item.packet.kind === "issue").packet;
  bench.receive({ origin, source: peers.guide.peer, data: intentFrom(firstIssue) });
  const oldInstance = peers.studio.slot.instance;
  const oldIssue = studioJoinOf(peers);

  const slot = bench.mount("studio", peers.studio.peer);
  assert.ok(slot.instance > oldInstance);
  bench.receive({ origin, source: peers.studio.peer, data: envelope("hello", "studio", slot.instance) });

  const run = bench.runner.latest("guide");
  assert.equal(run.state, "stopped");
  assert.equal(bench.runner.active.size, 0);
  // 另一席已生效画面保持；换上来的子页回到起场画面
  assert.equal(bench.surfaces.read("guide").section, "coast");
  assert.equal(bench.surfaces.read("studio").lighting, "paper");
  // 旧实例的迟到回执找不到对应场次，新实例不接手
  bench.receive({
    origin,
    source: peers.studio.peer,
    data: envelope("intent", "studio", oldInstance, {
      id: oldIssue.id, action: oldIssue.action, value: oldIssue.value
    })
  });
  assert.equal(bench.runner.latest("studio").state, "stopped");
});
test("双席交接等候回执超时，整场未通过且不消费后续步", () => {
  const { bench, peers, advanceTime } = setup();
  assert.equal(bench.start("guide", "handoff").ok, true);
  // 只放讲解席首步，让交接组停在等候中
  const firstIssue = peers.guide.out.find(item => item.packet.kind === "issue").packet;
  bench.receive({ origin, source: peers.guide.peer, data: intentFrom(firstIssue) });
  assert.equal(peers.studio.out.some(item => item.packet.kind === "issue"), true);
  advanceTime(5000);
  bench.runner.expire();
  const run = bench.runner.latest("guide");
  assert.equal(run.state, "failed");
  assert.equal(run.results.length, 1);
  assert.equal(bench.runner.active.size, 0);
});
test("双席剧目须两席都接通且起场画面相符，任一席忙则不开场", () => {
  const { bench } = setup();
  assert.equal(bench.runner.eligible("handoff", bench.registry.read("guide"),
    bench.surfaces.read("guide")).ok, true);
  assert.equal(bench.toggle("studio"), true);
  const blocked = bench.runner.eligible("handoff", bench.registry.read("guide"),
    bench.surfaces.read("guide"));
  assert.equal(blocked.ok, false);
  assert.ok(blocked.reasons.some(reason => reason.includes("展陈台")));
  assert.equal(bench.start("guide", "handoff").ok, false);
  assert.equal(bench.toggle("studio"), true);
  assert.equal(bench.start("guide", "handoff").ok, true);
});
function studioJoinOf(peers) {
  return peers.studio.out.find(item => item.packet.kind === "issue").packet;
}
