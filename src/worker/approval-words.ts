import type { ApprovalAction } from './db/schema'

/**
 * What an agent asks a person to approve, in words: for the approval page, the
 * Agents screen and the tool's answer. It names no channel kind.
 */

export type ApprovalSubject = {
  action: ApprovalAction
  /** The name of the rule, flow, channel or write key. `null` for a person. */
  target_name: string | null
  /** `null` for anything but a person, and once that person was deleted. */
  user_id: string | null
  /** Of a resubscribe, and of an address to allow again. */
  medium?: string | null
  /** Of a merge: whom the person becomes part of. */
  into_user_id?: string | null
  /** Of a publish: the flow was on already, so this only changes it. */
  was_on?: boolean
}

const words: Record<
  ApprovalAction,
  {
    /** Follows "Claude asks to". */
    ask: (name: string) => string
    /** The button. */
    button: string
    done: string
  }
> = {
  revoke_write_key: {
    ask: (name) => `revoke the write key ${name}`,
    button: 'Revoke key',
    done: 'The key is revoked. Servers that use it stop working within a minute.',
  },
  send_test_message: {
    ask: (name) => `send one test message with the channel ${name}`,
    button: 'Send test',
    done: 'The test message was sent.',
  },
  remove_channel: {
    ask: (name) => `remove the channel ${name}`,
    button: 'Remove channel',
    done: 'The channel is removed.',
  },
  turn_on_rule: {
    ask: (name) => `turn on ${name}`,
    button: 'Turn on',
    done: 'The rule is on.',
  },
  update_rule: {
    ask: (name) => `change the rule ${name}, which is on`,
    button: 'Apply changes',
    done: 'The changes are live.',
  },
  delete_rule: {
    ask: (name) => `delete the rule ${name}`,
    button: 'Delete rule',
    done: 'The rule is deleted.',
  },
  publish_flow: {
    ask: (name) => `turn on the flow ${name}`,
    button: 'Turn on',
    done: 'The flow is on, with what the agent asked to publish.',
  },
  delete_flow: {
    ask: (name) => `delete the flow ${name}`,
    button: 'Delete flow',
    done: 'The flow is deleted.',
  },
  resubscribe_person: {
    ask: (name) => `resubscribe ${name}`,
    button: 'Resubscribe',
    done: 'The person is subscribed again.',
  },
  allow_address: {
    ask: (name) => `allow the address of ${name} again, which bounced`,
    button: 'Allow address',
    done: 'Messages go to the address again.',
  },
  delete_person: {
    ask: (name) => `delete ${name}`,
    button: 'Delete person',
    done: 'The person is deleted.',
  },
  merge_people: {
    ask: (name) => `merge ${name}`,
    button: 'Merge',
    done: 'The two are one person now.',
  },
  resume_rule: {
    ask: (name) => `resume the rule ${name}, which is paused`,
    button: 'Resume',
    done: 'The rule goes on, and what it held goes out.',
  },
  resume_flow: {
    ask: (name) => `resume the flow ${name}, which is paused`,
    button: 'Resume',
    done: 'The flow goes on, and what it held goes out.',
  },
}

/** `turn on "Cart reminder"`: what follows "Claude asks to". */
export function approvalAsk(subject: ApprovalSubject): string {
  const { action, target_name, user_id, medium } = subject
  if (action === 'merge_people') {
    return user_id === null
      ? words[action].ask('two people')
      : `${words[action].ask(`the person ${user_id}`)} into ${subject.into_user_id ?? 'another one'}`
  }
  if (action === 'allow_address') {
    const person = user_id === null ? 'a person' : `the person ${user_id}`
    return `${words[action].ask(person)}${medium ? `, on ${medium}` : ''}`
  }
  if (action === 'delete_person' || action === 'resubscribe_person') {
    const person = user_id === null ? 'a person' : `the person ${user_id}`
    return `${words[action].ask(person)}${medium ? ` to ${medium}` : ''}`
  }
  const name = `"${target_name ?? ''}"`
  if (action === 'publish_flow' && subject.was_on) {
    return `publish changes to the flow ${name}, which is on`
  }
  return words[action].ask(name)
}

export function approvalButton({
  action,
  was_on,
}: Pick<ApprovalSubject, 'action' | 'was_on'>): string {
  return action === 'publish_flow' && was_on
    ? 'Publish changes'
    : words[action].button
}

export function approvalDone(action: ApprovalAction): string {
  return words[action].done
}
