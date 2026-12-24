// Pure text/transpiler module-graph builder for architecture tests; never imports production src modules.
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";

export interface FileEdges {
  readonly static: readonly string[];
  readonly lazy: readonly string[];
}

export interface ModuleGraph {
  readonly files: readonly string[];
  readonly staticEdges: ReadonlyMap<string, readonly string[]>;
  readonly lazyEdges: ReadonlyMap<string, readonly string[]>;
  readonly combinedEdges: ReadonlyMap<string, readonly string[]>;
}

const LOADER_BY_EXT: Readonly<Record<string, "ts" | "js">> = {
  ".ts": "ts", ".mts": "ts", ".cts": "ts",
  ".js": "js", ".mjs": "js", ".cjs": "js",
};

const isExplicitPathSpecifier = (specifier: string): boolean =>
  specifier === "." || specifier === ".." ||
  specifier.startsWith("./") || specifier.startsWith("../") ||
  isAbsolute(specifier);

function loaderFor(path: string): "ts" | "js" {
  const dot = path.lastIndexOf(".");
  const ext = dot === -1 ? "" : path.slice(dot);
  const loader = LOADER_BY_EXT[ext];
  if (loader === undefined) throw new Error(`Unsupported module extension for import-graph scan: ${path}`);
  return loader;
}

function toRepoRelative(root: string, resolved: string): string | null {
  if (!isAbsolute(resolved)) return null;
  const rel = relative(root, resolved).replaceAll("\\", "/");
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  if (rel.split("/").includes("node_modules")) return null;
  return rel;
}

/** Static (import/require) and lazy (dynamic import) in-repo targets declared by one file. */
export function fileEdges(root: string, path: string, source?: string): FileEdges {
  const text = source ?? readFileSync(join(root, path), "utf8");
  const scanned = new Bun.Transpiler({ loader: loaderFor(path) }).scan(text).imports;
  const fromDir = join(root, dirname(path));
  const staticTargets = new Set<string>();
  const lazyTargets = new Set<string>();
  for (const imp of scanned) {
    if (imp.kind === "require-resolve") continue;
    let resolved: string;
    try {
      resolved = Bun.resolveSync(imp.path, fromDir);
    } catch (error) {
      if (isExplicitPathSpecifier(imp.path)) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Unresolvable import ${JSON.stringify(imp.path)} in ${path}: ${message}`);
      }
      continue;
    }
    const target = toRepoRelative(root, resolved);
    if (target === null) continue;
    if (imp.kind === "dynamic-import") lazyTargets.add(target);
    else if (imp.kind === "import-statement" || imp.kind === "require-call") staticTargets.add(target);
    else throw new Error(`Unsupported import kind ${String(imp.kind)} in ${path}: ${imp.path}`);
  }
  return { static: [...staticTargets].sort(), lazy: [...lazyTargets].sort() };
}

/** Breadth-first module graph from seed repo-relative paths, scanning in-repo targets outside the seeds too. */
export function moduleGraph(root: string, paths: readonly string[]): ModuleGraph {
  const normalizedSeeds = [...new Set(paths.map(path => path.replaceAll("\\", "/")))].sort();
  const seen = new Set<string>(normalizedSeeds);
  const queue = [...normalizedSeeds];
  const staticEdges = new Map<string, readonly string[]>();
  const lazyEdges = new Map<string, readonly string[]>();
  const combinedEdges = new Map<string, readonly string[]>();
  while (queue.length > 0) {
    const file = queue.shift()!;
    const edges = fileEdges(root, file);
    staticEdges.set(file, edges.static);
    lazyEdges.set(file, edges.lazy);
    combinedEdges.set(file, [...new Set([...edges.static, ...edges.lazy])].sort());
    for (const target of [...edges.static, ...edges.lazy]) {
      if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return { files: [...seen].sort(), staticEdges, lazyEdges, combinedEdges };
}

/** Iterative Tarjan SCCs: components with >= 2 files or a self-import, sorted deterministically. */
export function cycles(files: readonly string[], edges: ReadonlyMap<string, readonly string[]>): string[][] {
  let nextIndex = 0;
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  for (const start of [...files].sort()) {
    if (index.has(start)) continue;
    const frames: { readonly node: string; readonly neighbors: readonly string[]; cursor: number }[] = [
      { node: start, neighbors: edges.get(start) ?? [], cursor: 0 },
    ];
    index.set(start, nextIndex);
    lowlink.set(start, nextIndex);
    nextIndex++;
    stack.push(start);
    onStack.add(start);
    while (frames.length > 0) {
      const top = frames[frames.length - 1]!;
      if (top.cursor < top.neighbors.length) {
        const neighbor = top.neighbors[top.cursor++]!;
        if (!index.has(neighbor)) {
          index.set(neighbor, nextIndex);
          lowlink.set(neighbor, nextIndex);
          nextIndex++;
          stack.push(neighbor);
          onStack.add(neighbor);
          frames.push({ node: neighbor, neighbors: edges.get(neighbor) ?? [], cursor: 0 });
        } else if (onStack.has(neighbor)) {
          lowlink.set(top.node, Math.min(lowlink.get(top.node)!, index.get(neighbor)!));
        }
      } else {
        frames.pop();
        if (frames.length > 0) {
          const parent = frames[frames.length - 1]!;
          lowlink.set(parent.node, Math.min(lowlink.get(parent.node)!, lowlink.get(top.node)!));
        }
        if (lowlink.get(top.node) === index.get(top.node)) {
          const component: string[] = [];
          while (true) {
            const member = stack.pop()!;
            onStack.delete(member);
            component.push(member);
            if (member === top.node) break;
          }
          if (component.length > 1 || (edges.get(top.node) ?? []).includes(top.node)) {
            components.push(component.sort());
          }
        }
      }
    }
  }
  return components.sort((a, b) => a[0]!.localeCompare(b[0]!));
}

/** Sorted unique `from -> to` edges wholly inside one SCC. */
export function cycleEdges(components: readonly (readonly string[])[], edges: ReadonlyMap<string, readonly string[]>): string[] {
  const result = new Set<string>();
  for (const component of components) {
    const members = new Set(component);
    for (const from of component) {
      for (const to of edges.get(from) ?? []) {
        if (members.has(to)) result.add(`${from} -> ${to}`);
      }
    }
  }
  return [...result].sort();
}
