// Compares the env names Docker mode gave an agent's container with those of the agent chart's Job
// template, so the two ways to start an agent stay the same. Names only, never a value.

// The containers of a run that the Job template has too.
export const ROLES = ['prepare', 'agent'];

const CONTAINER = new RegExp(`^\\s*- name: (${ROLES.join('|')})\\s*$`);
const END_OF_ENV = /^\s*(envFrom|volumeMounts|resources|securityContext):/;
const NAME = /^\s*- (?:\{ )?name: ([A-Z][A-Z0-9_]*)/;

/** The env names of each container in a rendered Job template: `{ prepare: [...], agent: [...] }`. */
export function namesInTemplate(manifest) {
  const names = Object.fromEntries(ROLES.map((role) => [role, []]));
  let role;
  let isEnv = false;

  for (const line of manifest.split('\n')) {
    const [, container] = line.match(CONTAINER) ?? [];

    if (container) role = container;
    if (container || END_OF_ENV.test(line)) isEnv = false;
    if (role && /^\s*env:\s*$/.test(line)) isEnv = true;

    const [, name] = line.match(NAME) ?? [];

    if (isEnv && name) names[role].push(name);
  }

  // NOTE: a template written in another way must not pass as one that requires nothing
  for (const one of ROLES) {
    if (!names[one].length) throw new Error(`Found no env names of the container "${one}" in the Job template`);
  }

  return names;
}

/** The names in `env` ("NAME=value" entries) that are not in `imageEnv`, the image's own. */
export function ownNames(env, imageEnv) {
  const namesOf = (entries) => entries.map((entry) => entry.split('=', 1)[0]);
  const fromImage = new Set(namesOf(imageEnv));
  const names = namesOf(env).filter((name) => !fromImage.has(name));

  return names;
}

/** What is wrong with the names of one container. `excused` are required ones that may be missing. */
export function differences({ names, required, allowed, excused = [] }) {
  const missing = required.filter((name) => !names.includes(name) && !excused.includes(name));
  const extra = names.filter((name) => !allowed.includes(name));
  const problems = [...missing.map((name) => `${name} is missing`), ...extra.map((name) => `${name} is not in the Job template`)];

  return problems;
}
