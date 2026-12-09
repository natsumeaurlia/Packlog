import fs from 'node:fs';
import path from 'node:path';
import type { Node, Rule } from '../rule.ts';

// The variables a deployment sets: the keys of `defineEnv({...})` and of a `vars: {...}` block.
const DECLARATION = ':matches(CallExpression[callee.name="defineEnv"], Property[key.name="vars"]) > ObjectExpression > Property';

const declaredName = (node: Node) => (node.type === 'Property' && node.key.type === 'Identifier' ? node.key.name : null);

const isFlagName = (name: string) => /^(ENABLE|DISABLE|FEATURE|FLAG|USE)_/.test(name) || /_(ENABLED|DISABLED|FLAG)$/.test(name);

export const noFeatureFlagEnv: Rule = {
  meta: {
    type: 'suggestion',
    docs: { description: 'A switch for a feature is code or a stored setting, not an environment variable.' },
    messages: {
      flag: '{{name}} is a feature switch. Ship the feature on, or store the choice with the other settings; the environment holds what differs between deployments.',
    },
  },
  create(context) {
    return {
      [DECLARATION](node) {
        const name = declaredName(node);
        if (name && isFlagName(name)) context.report({ node, messageId: 'flag', data: { name } });
      },
    };
  },
};

const sourcesByRoot = new Map<string, string>();

function readSources(cwd: string, globs: string[]): string {
  const root = `${cwd}\n${globs.join('\n')}`;
  let text = sourcesByRoot.get(root);
  if (text === undefined) {
    text = fs
      .globSync(globs, { cwd })
      .map((file) => fs.readFileSync(path.join(cwd, file), 'utf8'))
      .join('\n');
    sourcesByRoot.set(root, text);
  }
  return text;
}

export const noUnusedEnv: Rule = {
  meta: {
    type: 'problem',
    docs: { description: 'Every declared environment variable is read somewhere.' },
    messages: {
      unused: 'Nothing reads {{name}}. Remove it, here and from the setup instructions.',
    },
    schema: [{ type: 'object', properties: { sources: { type: 'array', items: { type: 'string' } } }, additionalProperties: false }],
    defaultOptions: [{ sources: [] }],
  },
  create(context) {
    const { sources } = context.options[0] as { sources: string[] };
    return {
      [DECLARATION](node) {
        const name = declaredName(node);
        const isRead = !name || new RegExp(`\\.${name}\\b`).test(readSources(context.cwd, sources));
        if (!isRead) context.report({ node, messageId: 'unused', data: { name } });
      },
    };
  },
};
