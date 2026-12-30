// Which copy of a package each of its dependents resolves to, so a second
// copy nested under one of them is a change to that one alone.

interface Copy {
  name: string;
  // Its entry: the same text is the same package.
  text: string;
  // Dependency name → the id of the copy it resolves to.
  dependencies: Map<string, string>;
}

export interface CopyTree {
  copies: Map<string, Copy>;
  // A place the project's own files resolve a name from → that name, and
  // the id of its copy.
  own: Map<string, { name: string; id: string }>;
}

export interface CopyChanges {
  // Package name → the packages with a copy that resolves to a changed one
  // of it, directly or further down.
  dependents: Map<string, Set<string>>;
  // Whether the project's own files may resolve `name` to a changed copy.
  reachesProject(name: string): boolean;
}

// By pair, since one copy can replace different ones for two dependents.
interface Pair {
  before: Copy | undefined;
  after: Copy | undefined;
  // The pairs that depend on it, and the name each uses for it.
  users: { pair: Pair; as: string }[];
  changed: boolean;
}

function addDependent(
  dependents: Map<string, Set<string>>,
  user: string | undefined,
  names: (string | undefined)[],
) {
  if (user === undefined) return;
  for (const name of names) {
    if (name === undefined || name === user) continue;
    const users = dependents.get(name) ?? new Set<string>();
    users.add(user);
    dependents.set(name, users);
  }
}

export function compareCopies(before: CopyTree, after: CopyTree): CopyChanges {
  const pairs = new Map<string, Pair>();
  const queue: Pair[] = [];
  const paired = new Set<string>();
  const pairOf = (from: string | undefined, to: string | undefined) => {
    const key = JSON.stringify([from, to]);
    let pair = pairs.get(key);
    if (pair) return pair;
    if (from !== undefined) paired.add(`before ${from}`);
    if (to !== undefined) paired.add(`after ${to}`);
    const a = from === undefined ? undefined : before.copies.get(from);
    const b = to === undefined ? undefined : after.copies.get(to);
    pair = { before: a, after: b, users: [], changed: a?.text !== b?.text };
    pairs.set(key, pair);
    queue.push(pair);
    return pair;
  };
  const visit = () => {
    for (let pair = queue.pop(); pair; pair = queue.pop()) {
      const from = pair.before?.dependencies;
      const to = pair.after?.dependencies;
      for (const as of new Set([
        ...(from?.keys() ?? []),
        ...(to?.keys() ?? []),
      ])) {
        pairOf(from?.get(as), to?.get(as)).users.push({ pair, as });
      }
    }
  };

  const own: { name: string; pair: Pair }[] = [];
  for (const place of new Set([...before.own.keys(), ...after.own.keys()])) {
    const from = before.own.get(place);
    const to = after.own.get(place);
    const name = from?.name ?? to?.name;
    if (name !== undefined) own.push({ name, pair: pairOf(from?.id, to?.id) });
  }
  visit();
  // A copy nothing resolves to is compared with the one in its place, since
  // a change to it still counts.
  const unpaired = (tree: CopyTree, side: string, id: string) =>
    tree.copies.has(id) && !paired.has(`${side} ${id}`) ? id : undefined;
  for (const id of new Set([...before.copies.keys(), ...after.copies.keys()])) {
    const from = unpaired(before, "before", id);
    const to = unpaired(after, "after", id);
    if (from !== undefined || to !== undefined) pairOf(from, to);
  }
  visit();

  const dependents = new Map<string, Set<string>>();
  const changed = [...pairs.values()].filter((pair) => pair.changed);
  // An array's iterator visits what the loop pushes, too.
  for (const { before: a, after: b, users } of changed) {
    for (const { pair, as } of users) {
      const user = pair.after?.name ?? pair.before?.name;
      addDependent(dependents, user, [as, a?.name, b?.name]);
      if (pair.changed) continue;
      pair.changed = true;
      changed.push(pair);
    }
  }
  const reached = new Map<string, boolean>();
  for (const { name, pair } of own) {
    reached.set(name, pair.changed || reached.get(name) === true);
    if (!pair.changed) continue;
    // An alias is a dependent of the package it names.
    addDependent(dependents, name, [pair.before?.name, pair.after?.name]);
  }
  return {
    dependents,
    // pnpm's lockfile doesn't show a name hoisted for the project to import.
    reachesProject: (name) => reached.get(name) ?? true,
  };
}
