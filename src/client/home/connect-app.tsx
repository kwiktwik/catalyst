import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import { limits } from '../../worker/limits'
import { agentClients } from '../agent-block'
import { agentsPath, WhatAgentsRead } from '../agent-key'
import { api, unwrap } from '../api'
import {
  Button,
  Callout,
  CodeBlock,
  CopyButton,
  ErrorLine,
  errorFor,
  linkLook,
  Tabs,
} from '../ui'
import { statusKey } from './model'
import type { SetupPrompt } from './setup-prompt'

/** One event without any code, marked as a sample, so the next steps have something to show. */
function SampleEvent({ productId }: { productId: string }) {
  const queryClient = useQueryClient()
  const send = useMutation({
    mutationFn: () =>
      unwrap(
        api.products[':id']['sample-event'].$post({ param: { id: productId } }),
      ),
    onSettled: () =>
      Promise.all(
        [statusKey(productId), ['event-names', productId]].map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      ),
  })
  return (
    <div className="space-y-3">
      <h3 className="font-semibold">No code at hand?</h3>
      <p className="text-muted">
        Send a sample event to try the next steps. It starts no rule and no
        flow, and this step still waits for an event from your app.
      </p>
      <Button
        variant="quiet"
        disabled={send.isPending}
        onClick={() => send.mutate()}
      >
        {send.isPending ? 'Sending…' : 'Send a sample event'}
      </Button>
      <ErrorLine message={errorFor(send.error, null)} />
      {send.data ? (
        <Callout tone="good" role="status">
          Sample {send.data.event.name} received. You can go on with the next
          steps and connect your app later.
        </Callout>
      ) : null}
    </div>
  )
}

/** What step 1 holds: the prompt for an agent, one call to make by hand, and a sample event. */
export function ConnectApp({
  productId,
  setup,
  sample,
}: {
  productId: string
  setup: SetupPrompt
  /** A sample event may be sent: no rule and no flow is on. */
  sample: boolean
}) {
  const { freshKey, autoCopied, prompt, curl, atKeyLimit, create, agent } =
    setup
  return (
    <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
      <div className="min-w-0 space-y-3">
        <h3 className="font-semibold">With your coding agent</h3>
        <p className="text-muted">
          {freshKey ? (
            <>
              {autoCopied
                ? 'Prompt copied with your new write key'
                : 'Your setup prompt is ready'}
              . Key <code className="font-mono">ck_…{freshKey.slice(-4)}</code>{' '}
              is in the prompt below. It is shown only once: after you leave or
              reload, only the last 4 characters remain.
            </>
          ) : atKeyLimit ? (
            `This product already has ${limits.activeWriteKeysPerProduct} active keys. Revoke one under Settings → Write keys to create another here, or copy the prompt below.`
          ) : setup.signIn ? (
            'Creates a write key for your server and copies one prompt that holds it. Paste it into your agent, which then opens Catalyst in your browser to sign in.'
          ) : (
            'Creates a write key for your server and a key for your agent, and copies one prompt that holds both. Paste it into your agent.'
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          {freshKey ? (
            <>
              <CopyButton text={prompt} label="Copy prompt" />
              <CopyButton
                text={freshKey}
                label="Copy key only"
                variant="quiet"
              />
            </>
          ) : (
            <>
              <Button
                disabled={atKeyLimit || create.isPending}
                onClick={() => create.mutate()}
              >
                {create.isPending ? 'Creating…' : 'Create key & copy prompt'}
              </Button>
              <CopyButton text={prompt} label="Copy prompt" variant="quiet" />
            </>
          )}
        </div>
        <ErrorLine message={errorFor(create.error, null)} />
        {setup.noAgentKey ? (
          <p className="text-muted">
            No agent key was made, so the prompt asks for one. Create it on{' '}
            <Link to={agentsPath(productId)} className={linkLook}>
              Agents
            </Link>
            .
          </p>
        ) : null}
        {freshKey || setup.signIn ? null : <WhatAgentsRead access="build" />}
        <Tabs
          label="Your coding agent"
          tabs={agentClients}
          selected={agent.client}
          onSelect={agent.choose}
        >
          <CodeBlock label="Prompt for your agent" tall>
            {prompt}
          </CodeBlock>
        </Tabs>
      </div>
      <div className="min-w-0 space-y-6">
        <div className="space-y-3">
          <h3 className="font-semibold">Or make the call yourself</h3>
          <CodeBlock label="Command to send an event">{curl}</CodeBlock>
          <CopyButton text={curl} label="Copy call" variant="quiet" />
        </div>
        {sample ? <SampleEvent productId={productId} /> : null}
      </div>
    </div>
  )
}
