// The comparison of the env names Docker mode sets with those of the Job template.
import { differences, namesInTemplate, ownNames } from './env-names.mjs';
import { describe, it } from 'node:test';
import assert from 'assert/strict';

describe('env-names.mjs', () => {
  // NOTE: written as the agent chart renders it, inside its ConfigMap
  const TEMPLATE = `
data:
  job.yaml: |
    spec:
      template:
        spec:
          volumes:
            - name: workspace
          initContainers:
            - name: prepare
              image: agent:v1
              env:
                - { name: RUN_ID, value: "__RUN_ID__" }
                - { name: GITHUB_HOST, value: "github.com" }
              volumeMounts:
                - { name: workspace, mountPath: /workspace }
          containers:
            - name: agent
              image: agent:v1
              env:
                - { name: RUN_ID, value: "__RUN_ID__" }
                - name: LLM_API_KEY
                  valueFrom: { secretKeyRef: { name: litellm-agent-key, key: LLM_API_KEY } }
                - { name: RUN_CODE, value: "__RUN_CODE__" }
              envFrom:
                - secretRef: { name: agent-env-acme, optional: true }
              volumeMounts:
                - { name: workspace, mountPath: /workspace }
`;

  it('reads the names of each container', () => {
    assert.deepEqual(namesInTemplate(TEMPLATE), {
      prepare: ['RUN_ID', 'GITHUB_HOST'],
      agent: ['RUN_ID', 'LLM_API_KEY', 'RUN_CODE'],
    });
  });

  it('refuses a template in which it finds no names', () => {
    const renamed = TEMPLATE.replace('- name: agent\n', '- name: main\n');

    assert.throws(() => namesInTemplate(renamed), { message: 'Found no env names of the container "agent" in the Job template' });
  });

  it('leaves out the names the image sets itself', () => {
    const names = ownNames(['PATH=/bin', 'RUN_ID=run-1', 'OPTIONS={"a":"b=c"}'], ['PATH=/usr/bin']);

    assert.deepEqual(names, ['RUN_ID', 'OPTIONS']);
  });

  const required = ['RUN_ID', 'LLM_API_KEY'];
  const allowed = [...required, 'GITHUB_API_URL'];
  const cases = [
    { name: 'takes the required names', names: required, problems: [] },
    { name: 'takes an allowed name too', names: [...required, 'GITHUB_API_URL'], problems: [] },
    { name: 'finds a missing name', names: ['RUN_ID'], problems: ['LLM_API_KEY is missing'] },
    { name: 'takes an excused name that is missing', names: ['RUN_ID'], excused: ['LLM_API_KEY'], problems: [] },
    { name: 'finds only what is not excused', names: [], excused: ['LLM_API_KEY'], problems: ['RUN_ID is missing'] },
    { name: 'finds an extra name', names: [...required, 'NEW_NAME'], problems: ['NEW_NAME is not in the Job template'] },
  ];

  for (const { name, names, excused, problems } of cases) {
    it(name, () => {
      assert.deepEqual(differences({ names, required, allowed, excused }), problems);
    });
  }
});
