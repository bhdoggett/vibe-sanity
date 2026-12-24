/** `cli.ts master ...`: the commands that read and change the master checklist file. */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Args } from "./commands.ts";
import { gitStateOrNone, originUrl } from "./git.ts";
import {
  findMaster,
  MASTER_FILE,
  masterItems,
  normalizeRemote,
  readLinks,
  readMaster,
  validateMaster,
  writeLinks,
  writeMaster,
} from "./master.ts";
import type { MasterFile, MasterItem } from "./master.ts";

const str = (args: Args, name: string): string | undefined => {
  const v = args.flags[name];
  return typeof v === "string" ? v : undefined;
};
const list = (s: string): string[] => s.split(",").map((x) => x.trim()).filter((x) => x.length > 0);

/** The master file as markdown: areas as headings, items as bullets, steps numbered under them. */
export function masterMarkdown(m: MasterFile): string {
  const out: string[] = [`# ${m.app}`, ""];
  for (const a of m.areas) {
    out.push(`## ${a.heading}`, "");
    if (a.note) out.push(a.note, "");
    for (const it of a.items) {
      out.push(`- ${it.text}`);
      (it.steps ?? []).forEach((s, i) => out.push(`  ${i + 1}. ${s}`));
    }
    out.push("");
  }
  if (m.not_covered?.length) out.push("## Not covered", "", ...m.not_covered.map((n) => `- ${n}`), "");
  return `${out.join("\n").replace(/\n+$/, "")}\n`;
}

const today = () => new Date().toISOString().slice(0, 10);
const NO_MASTER = "No master checklist found; run master init or pass --master <path>";

function cmdFind(root: string, args: Args): number {
  const path = findMaster(root, { flag: str(args, "master") });
  if (!path) return 0;
  console.log(path);
  let n = "?";
  try {
    n = String(masterItems(readMaster(path)).length);
  } catch {
    /* an unreadable file: `validate` says why */
  }
  console.error(`(${n} items)`);
  return 0;
}

function cmdLink(root: string, args: Args): number {
  const url = originUrl(root);
  if (!url) {
    console.error("This repo has no origin remote to link by; add one with `git remote add origin <url>`");
    return 1;
  }
  const target = args.positional[1];
  if (!target && !args.flags.checkout) {
    console.error("master link needs <path> or --checkout");
    return 2;
  }
  const key = normalizeRemote(url);
  const links = readLinks();
  if (target) links.masters[key] = resolve(target);
  if (args.flags.checkout) links.checkouts[key] = root;
  writeLinks(links);
  return 0;
}

function cmdAddItem(m: MasterFile, args: Args): MasterFile {
  const area = str(args, "area");
  const id = str(args, "id");
  const text = str(args, "text");
  if (!area || !id || !text) throw new Error("master add needs --area, --id and --text");
  if (masterItems(m).some((x) => x.item.id === id)) throw new Error(`the id "${id}" is already used`);
  const item: MasterItem = { id, text, added: { on: today(), from: "manual" } };
  const steps = args.all.steps;
  if (steps?.length) item.steps = steps;
  const surface = str(args, "surface");
  if (surface) item.surface = surface as MasterItem["surface"];
  const risk = str(args, "risk");
  if (risk) item.risk = risk as MasterItem["risk"];
  const repo = str(args, "repo");
  if (repo) item.repo = repo;
  const uses = str(args, "uses");
  if (uses) item.uses = list(uses);
  const paths = str(args, "paths");
  if (paths) item.paths = list(paths);
  const hit = m.areas.find((a) => a.heading === area);
  if (hit) hit.items.push(item);
  else m.areas.push({ heading: area, items: [item] });
  return m;
}

export async function cmdMaster(args: Args, agent: string): Promise<number> {
  void agent;
  const sub = args.positional[0];
  const root = gitStateOrNone(process.cwd()).root;
  switch (sub) {
    case "find": return cmdFind(root, args);
    case "link": return cmdLink(root, args);
    case "add": case "remove": case "list": case "render": case "validate": {
      const path = findMaster(root, { flag: str(args, "master") });
      if (!path) {
        console.error(NO_MASTER);
        return 1;
      }
      switch (sub) {
        case "validate": {
          let raw: unknown;
          try {
            raw = JSON.parse(readFileSync(path, "utf8"));
          } catch (e) {
            console.error(`cannot read the master file ${path}: ${(e as Error).message}`);
            return 1;
          }
          const problems = validateMaster(raw);
          if (problems.length) {
            console.error(`the master file ${path} has problems:\n- ${problems.join("\n- ")}`);
            return 1;
          }
          console.log(`${path} is valid`);
          return 0;
        }
        case "list":
          for (const { area, item } of masterItems(readMaster(path))) console.log(`${area} · ${item.id} · ${item.text}`);
          return 0;
        case "render": {
          const md = masterMarkdown(readMaster(path));
          const output = str(args, "output");
          if (output) {
            writeFileSync(resolve(output), md);
            console.log(`Wrote ${resolve(output)}`);
          } else process.stdout.write(md);
          return 0;
        }
        case "remove": {
          const id = args.positional[1];
          if (!id) {
            console.error("master remove needs an item id");
            return 2;
          }
          const m = readMaster(path);
          if (!masterItems(m).some((x) => x.item.id === id)) throw new Error(`no item with the id "${id}"`);
          for (const a of m.areas) a.items = a.items.filter((it) => it.id !== id);
          writeMaster(path, m);
          return 0;
        }
        default: {
          const m = cmdAddItem(readMaster(path), args);
          const problems = validateMaster(m);
          if (problems.length) throw new Error(`the new item is not valid:\n- ${problems.join("\n- ")}`);
          writeMaster(path, m);
          return 0;
        }
      }
    }
    default:
      console.error(`master: unknown subcommand ${sub ?? "(none)"}; see ${MASTER_FILE} commands in the usage`);
      return 2;
  }
}
