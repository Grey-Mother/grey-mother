// NOTE: keeps the two ways to start an agent the same: Docker mode and the agent chart's Job template; names only, never a value

export const ROLES = ['prepare', 'agent'];
const CONTAINER = new RegExp(`^\\s*- name: (${ROLES.join('|')})\\s*$`);
const END_OF_ENV = /^\s*(envFrom|volumeMounts|resources|securityContext):/;
const START_OF_ENV = /^\s*env:\s*$/;
const NAME = /^\s*- (?:\{ )?name: ([A-Z][A-Z0-9_]*)/;

// NOTE: which container a line belongs to, and whether it is among that container's env names
function placeOf({ role, isEnv }, line) {
  const [, container] = line.match(CONTAINER) ?? [];

  if (container) return { role: container, isEnv: false };

  if (END_OF_ENV.test(line)) return { role, isEnv: false };

  if (role && START_OF_ENV.test(line)) return { role, isEnv: true };

  return { role, isEnv };
}

// NOTE: a template written in another way must not pass as one that requires nothing
function assertNamesFound(names) {
  const empty = ROLES.find((role) => !names[role].length);

  if (empty) throw new Error(`Found no env names of the container "${empty}" in the Job template`);
}

export function namesInTemplate(manifest) {
  const found = [];
  const lines = manifest.split('\n');

  let place = { isEnv: false };

  for (const line of lines) {
    const [, name] = line.match(NAME) ?? [];

    place = placeOf(place, line);
    if (place.isEnv && name) found.push({ role: place.role, name });
  }

  const entries = ROLES.map((role) => [role, found.filter((one) => one.role === role).map(({ name }) => name)]);
  const names = Object.fromEntries(entries);

  assertNamesFound(names);

  return names;
}

// NOTE: Docker lists the image's own variables with the container's, as NAME=value
export function ownNames(env, imageEnv) {
  const namesOf = (entries) => entries.map((entry) => entry.split('=', 1)[0]);
  const imageNames = namesOf(imageEnv);
  const fromImage = new Set(imageNames);
  const names = namesOf(env).filter((name) => !fromImage.has(name));

  return names;
}

// NOTE: `excused` are required names that may be missing
export function differences({ names, required, allowed, excused = [] }) {
  const missing = required.filter((name) => !names.includes(name) && !excused.includes(name));
  const extra = names.filter((name) => !allowed.includes(name));
  const problems = [...missing.map((name) => `${name} is missing`), ...extra.map((name) => `${name} is not in the Job template`)];

  return problems;
}
