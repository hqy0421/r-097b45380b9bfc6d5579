import { envelope } from "../contract/wire.js";
import { getProfile } from "../contract/profiles.js";
import { matchFields } from "../preview/comparison.js";
import { getProgram } from "./programs.js";

export class RehearsalRunner {
  constructor(clock, issue, deadline = 5000, context = null) {
    this.clock = clock;
    this.issue = issue;
    this.deadline = deadline;
    this.context = context;
    this.nextRun = 1;
    this.nextDelivery = 2;
    this.active = new Map();
    this.history = [];
  }

  eligible(key, slot, surface) {
    const program = getProgram(key);
    if (!program || !slot) return { ok: false, reasons: ["请接通本排练所属席位"] };
    if (program.joint) return this.checkJointStart(program, slot.seat);
    return this.checkStart(program, slot, surface);
  }

  checkStart(program, slot, surface) {
    if (!program || !slot || slot.phase !== "ready" || program.seat !== slot.seat) {
      return { ok: false, reasons: ["请接通本排练所属席位"] };
    }
    if (this.active.has(slot.seat)) return { ok: false, reasons: ["本席正在排练"] };
    const matches = matchFields(surface, program.start);
    if (!matches.ok) {
      return {
        ok: false,
        reasons: matches.differences.map(item => item.title + "与起场画面不符")
      };
    }
    return { ok: true, reasons: [] };
  }

  checkJointStart(program, seat) {
    if (!program.joint.includes(seat)) return { ok: false, reasons: ["请接通本排练所属席位"] };
    const reasons = [];
    for (const required of program.joint) {
      const name = getProfile(required).title;
      if (this.active.has(required)) {
        reasons.push(name + "正在排练");
        continue;
      }
      const slot = this.context?.readSlot(required);
      if (!slot || slot.phase !== "ready") {
        reasons.push(name + "尚未接通");
        continue;
      }
      const matches = matchFields(this.context?.readSurface(required), program.start[required]);
      for (const item of matches.differences) {
        reasons.push(name + item.title + "与起场画面不符");
      }
    }
    return { ok: reasons.length === 0, reasons };
  }

  start(key, slot, surface) {
    return this.launch(getProgram(key), slot, surface);
  }

  launch(program, slot, surface) {
    if (!program || !slot) return { ok: false, reasons: ["请接通本排练所属席位"] };
    if (program.joint) return this.launchJoint(program, slot.seat);
    const verdict = this.checkStart(program, slot, surface);
    if (!verdict.ok) return verdict;
    const run = {
      id: this.nextRun++,
      key: program.key,
      title: program.title,
      joint: false,
      seat: slot.seat,
      seats: [slot.seat],
      instance: slot.instance,
      instances: new Map([[slot.seat, slot.instance]]),
      program,
      index: 0,
      ids: [],
      issued: [],
      results: [],
      initial: { ...surface },
      started: this.clock(),
      until: null,
      finished: null,
      state: "running",
      reason: ""
    };
    this.active.set(slot.seat, run);
    this.dispatchNext(run);
    return { ok: true, id: run.id };
  }

  launchJoint(program, seat) {
    const verdict = this.checkJointStart(program, seat);
    if (!verdict.ok) return verdict;
    const instances = new Map(
      program.joint.map(required => [required, this.context.readSlot(required).instance])
    );
    const primary = program.joint[0];
    const run = {
      id: this.nextRun++,
      key: program.key,
      title: program.title,
      joint: true,
      seat: primary,
      seats: [...program.joint],
      instance: instances.get(primary),
      instances,
      program,
      index: 0,
      ids: [],
      issued: [],
      results: [],
      initial: { ...this.context.readSurface(primary) },
      started: this.clock(),
      until: null,
      finished: null,
      state: "running",
      reason: ""
    };
    for (const required of program.joint) this.active.set(required, run);
    this.dispatchNext(run);
    return { ok: true, id: run.id };
  }

  dispatchNext(run) {
    const steps = run.program.steps;
    const begin = run.index;
    const token = steps[begin]?.join;
    const group = [begin];
    if (token) {
      for (let index = begin + 1; index < steps.length && steps[index].join === token; index++) {
        group.push(index);
      }
    }
    for (const index of group) {
      if (!this.issueStep(run, index)) return;
    }
  }

  issueStep(run, index) {
    if (run.issued[index]) return true;
    const step = run.program.steps[index];
    const seat = step.seat ?? run.seat;
    let id = run.ids[step.reuse];
    if (id === undefined) {
      id = this.nextDelivery;
      this.nextDelivery += 2;
    }
    run.ids[index] = id;
    run.issued[index] = true;
    run.until = this.clock() + this.deadline;
    const packet = envelope("issue", seat, run.instances.get(seat), {
      id,
      action: step.action,
      value: step.value
    });
    if (!this.issue(packet)) {
      this.finish(run, "stopped", "子页已离席");
      return false;
    }
    return true;
  }

  observe(row, surface) {
    const intent = row.intent;
    const run = this.active.get(intent.seat);
    if (!run || run.instances.get(intent.seat) !== intent.instance) return;
    const index = run.program.steps.findIndex((step, cursor) =>
      (step.seat ?? run.seat) === intent.seat && !run.results[cursor] && run.ids[cursor] === intent.id);
    if (index < 0) return;
    const step = run.program.steps[index];
    if (step.action !== intent.action || step.value !== intent.value) return;
    const matches = matchFields(surface, step.fields);
    const ok = row.status === step.status && matches.ok;
    run.results[index] = {
      index,
      title: step.title,
      id: intent.id,
      serial: row.serial,
      expected: step.status,
      status: row.status,
      revision: row.revision,
      at: row.at,
      original: row.original,
      before: { ...row.before },
      after: { ...row.after },
      differences: matches.differences,
      ok
    };
    if (!ok) {
      this.finish(run, "failed", "交付结论或展签画面与该步约定不同");
      return;
    }
    let frontier = 0;
    while (run.results[frontier]) frontier++;
    run.index = frontier;
    if (frontier === run.program.steps.length) {
      this.finish(run, "passed", "本场步骤已全部核实");
    } else if (!run.issued[frontier]) {
      this.dispatchNext(run);
    }
  }

  finish(run, state, reason) {
    run.state = state;
    run.reason = reason;
    run.finished = this.clock();
    run.until = null;
    for (const seat of run.seats) {
      if (this.active.get(seat) === run) this.active.delete(seat);
    }
    this.history.unshift(run);
    if (this.history.length > 16) this.history.pop();
  }

  cancel(seat, reason) {
    const run = this.active.get(seat);
    if (!run) return false;
    this.finish(run, "stopped", reason);
    return true;
  }

  expire() {
    for (const run of new Set(this.active.values())) {
      if (run.until !== null && this.clock() >= run.until) {
        this.finish(run, "failed", "等候本步回执超时");
      }
    }
  }

  latest(seat) {
    const run = this.active.get(seat) ??
      this.history.find(item => item.seats.includes(seat));
    return run ? structuredClone(run) : null;
  }

  completed(seat) {
    return this.history
      .filter(run => run.seats.includes(seat))
      .map(run => structuredClone(run));
  }
}
