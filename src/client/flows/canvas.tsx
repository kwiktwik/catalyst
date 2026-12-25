import {
  Background,
  BaseEdge,
  type Edge,
  type EdgeProps,
  getSmoothStepPath,
  getViewportForBounds,
  Handle,
  type Node,
  type NodeProps,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Viewport,
} from '@xyflow/react'
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { DraftStep } from '../../worker/flows/definition'
import { buttonLook } from '../ui'
import './canvas.css'
import {
  boxOf,
  type Drawn,
  drawFlow,
  type Line,
  type Took,
  turn,
} from './graph'
import { allSteps, type Place, sideNamed } from './tree'

/**
 * The flow drawn from top to bottom with React Flow. Only `visual.tsx` loads
 * this file, and only when a person opens it. It shows the steps and moves the
 * view; what a card holds and every change come from who draws it.
 */

export type CanvasProps = {
  steps: DraftStep[]
  /** The part whose settings are open. It is brought into the view. */
  open: string | null
  start: ReactNode
  /** What ends the flow early, where that is shown. */
  exit?: ReactNode
  drawStep: (step: DraftStep) => ReactNode
  /** The + on a line, where steps can be added. */
  drawGap?: (place: Place) => ReactNode
  /** While a test is shown: the side its event took at a condition. */
  took?: (stepId: string) => Took | undefined
}

type PartNode = Node<{ part: Drawn }>
type LineEdge = Edge<{ line: Line; bend: 'top' | 'bottom' }>

/** From here down the words of a card cannot be read. */
const readable = 0.7
const smallest = 0.1
const margin = 16
/** Kept free at the top, for the zoom buttons. */
const bar = 56
/** Kept free below a card, for the + after it or the ones at the start of its sides. */
const below = 112

const Drawing = createContext<
  (CanvasProps & { numbers: ReadonlyMap<string, number> }) | null
>(null)

/** A part, with the points its lines come in at and go out of. */
function PartView({ data: { part } }: NodeProps<PartNode>) {
  return (
    <>
      <Handle type="target" position={Position.Top} />
      <PartBody part={part} />
      <Handle type="source" position={Position.Bottom} />
    </>
  )
}

function PartBody({ part }: { part: Drawn }) {
  const drawing = useContext(Drawing)
  if (!drawing) return null
  const { numbers, drawGap, drawStep, start, exit } = drawing
  const { width, height } = part
  switch (part.type) {
    // A card is as high as its words make it.
    case 'start':
    case 'exit':
    case 'step':
      return (
        <div className="pointer-events-auto" style={{ width }}>
          {part.type === 'step'
            ? drawStep(part.step)
            : part.type === 'start'
              ? start
              : exit}
        </div>
      )
    case 'gap':
      return (
        <div className="pointer-events-auto" style={{ width, height }}>
          {drawGap?.(part.place)}
        </div>
      )
    case 'side':
      return (
        <p
          style={{ width, height }}
          className="rounded-full bg-idle-soft text-center text-xs leading-5 font-medium text-idle"
        >
          {part.side === 'yes' ? 'Yes' : 'No'}
          <span className="sr-only">, step {numbers.get(part.of)}</span>
        </p>
      )
    case 'join':
      return (
        <div
          style={{ width, height }}
          className="rounded-full bg-line-strong"
        />
      )
    case 'finish':
      return (
        <p
          style={{ width, height }}
          className="rounded-full border border-line bg-subtle text-center text-xs leading-[26px] text-muted"
        >
          The flow ends
        </p>
      )
  }
}

function LineView({
  sourceX,
  sourceY,
  targetX,
  targetY,
  data,
}: EdgeProps<LineEdge>) {
  const [path] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition: Position.Bottom,
    targetX,
    targetY,
    targetPosition: Position.Top,
    // Both sides of a condition turn at one height.
    centerY: data?.bend === 'top' ? sourceY + turn : targetY - turn,
    offset: 0,
    borderRadius: 8,
  })
  return (
    <BaseEdge
      path={path}
      interactionWidth={0}
      className={
        data?.line.taken ? 'line-taken' : data?.line.dead ? 'line-dead' : ''
      }
    />
  )
}

const nodeTypes = { part: PartView }
const edgeTypes = { line: LineView }

function ViewButton({
  label,
  onClick,
  children,
}: {
  label: string
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={buttonLook('quiet')}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        className="h-5 w-4 fill-none stroke-current stroke-[1.5]"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {children}
      </svg>
    </button>
  )
}

function CanvasView(props: CanvasProps) {
  const { steps, open, took, exit } = props
  const flow = useReactFlow()
  const frame = useRef<HTMLDivElement>(null)
  // What React Flow measured, because a card grows with its words.
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(new Map())
  const [first, setFirst] = useState<Viewport | null>(null)
  const pressed = useRef(Number.NEGATIVE_INFINITY)
  const numbers = useMemo(
    () => new Map(allSteps(steps).map((step, index) => [step.id, index + 1])),
    [steps],
  )
  const { parts, lines } = drawFlow(steps, {
    gaps: props.drawGap !== undefined,
    exit: exit !== undefined,
    heights,
    took,
  })

  const nodes = parts.map((part): PartNode => {
    const inside = part.type === 'step' ? sideNamed(part.list) : null
    return {
      id: part.id,
      type: 'part',
      position: { x: part.x, y: part.y },
      data: { part },
      measured: { width: part.width, height: part.height },
      ...(part.type === 'step'
        ? {
            ariaRole: 'group' as const,
            ariaLabel: `Step ${numbers.get(part.id)}${inside ? `, in ${inside.word} of step ${numbers.get(inside.stepId)}` : ''}`,
          }
        : {}),
      domAttributes: {
        'aria-roledescription': undefined,
        'aria-hidden': part.type === 'join' ? true : undefined,
      },
    }
  })
  const joins = new Set(
    parts.filter((part) => part.type === 'join').map((part) => part.id),
  )
  const edges = lines.map(
    (line): LineEdge => ({
      id: `${line.from}>${line.to}`,
      type: 'line',
      source: line.from,
      target: line.to,
      data: { line, bend: joins.has(line.to) ? 'bottom' : 'top' },
      // The order of the steps says the same.
      domAttributes: { 'aria-hidden': true },
    }),
  )

  /** Moves the view just so far that the part is in it. */
  function reveal(id: string) {
    const part = parts.find((one) => one.id === id)
    const size = frame.current
    if (!part || !size) return
    const { x, y, zoom } = flow.getViewport()
    const by = (
      from: number,
      length: number,
      room: number,
      before: number,
      after: number,
    ) => {
      const over = Math.max(0, from + length + after - room)
      return from - over < before ? before - from : -over
    }
    const dx = by(
      part.x * zoom + x,
      part.width * zoom,
      size.clientWidth,
      margin,
      margin,
    )
    const dy = by(
      part.y * zoom + y,
      part.height * zoom,
      size.clientHeight,
      bar,
      below * zoom,
    )
    if (dx !== 0 || dy !== 0) {
      void flow.setViewport({ x: x + dx, y: y + dy, zoom })
    }
  }

  function fit() {
    const size = frame.current
    if (!size) return
    void flow.setViewport(
      getViewportForBounds(
        boxOf(parts),
        size.clientWidth,
        size.clientHeight,
        smallest,
        1,
        { top: `${bar}px`, x: `${margin}px`, bottom: `${margin}px` },
      ),
    )
  }

  // It starts at the top, as wide as it can still be read.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only once, before the first picture
  useLayoutEffect(() => {
    if (!frame.current) return
    const { clientWidth } = frame.current
    const box = boxOf(parts)
    const zoom = Math.min(
      1,
      Math.max(readable, (clientWidth - 2 * margin) / box.width),
    )
    const fits = box.width * zoom <= clientWidth
    setFirst({
      // What is wider than the view starts with the line in the middle.
      x: clientWidth / 2 - (fits ? box.x + box.width / 2 : 0) * zoom,
      y: bar,
      zoom,
    })
  }, [])

  // Its place changes while cards are measured, and with what is typed in the
  // settings. It is followed until the person does something on the canvas.
  const followed = useRef<string | null>(null)
  const show = useRef(reveal)
  useEffect(() => {
    show.current = reveal
  })
  useEffect(() => {
    followed.current = open
  }, [open])
  // biome-ignore lint/correctness/useExhaustiveDependencies: after every change of the place or the choice
  useEffect(() => {
    if (first && followed.current !== null) show.current(followed.current)
  }, [first, open, heights])
  const letGo = () => {
    followed.current = null
  }

  return (
    <div
      ref={frame}
      onPointerDownCapture={letGo}
      onFocusCapture={letGo}
      onWheelCapture={letGo}
      className="relative h-[60dvh] min-h-96 overflow-clip rounded-lg border border-line lg:h-[calc(100dvh-16rem)]"
    >
      <div className="absolute top-2 right-2 z-10 flex gap-1">
        <ViewButton label="Zoom out" onClick={() => void flow.zoomOut()}>
          <path d="M3 8h10" />
        </ViewButton>
        <ViewButton label="Zoom in" onClick={() => void flow.zoomIn()}>
          <path d="M3 8h10M8 3v10" />
        </ViewButton>
        <ViewButton label="Fit to screen" onClick={fit}>
          <path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" />
        </ViewButton>
      </div>
      {first ? (
        <Drawing value={{ ...props, numbers }}>
          <ReactFlow
            // Its own role, "application", would hide the plain text from screen readers.
            ref={(element) => {
              element?.setAttribute('role', 'group')
            }}
            aria-label="Flow, drawn"
            // Not `hidden`, its own: the browser scrolls that to a + at the edge
            // that is clicked, and a scroll closes the menu again.
            className="flow-canvas overflow-clip!"
            forceColorMode="light"
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            defaultViewport={first}
            minZoom={smallest}
            maxZoom={1.5}
            nodesDraggable={false}
            nodesConnectable={false}
            nodesFocusable={false}
            edgesFocusable={false}
            elementsSelectable={false}
            disableKeyboardA11y
            deleteKeyCode={null}
            selectionKeyCode={null}
            multiSelectionKeyCode={null}
            panActivationKeyCode={null}
            zoomActivationKeyCode={null}
            zoomOnDoubleClick={false}
            panOnScroll
            onNodesChange={(changes) => {
              const next = new Map(heights)
              for (const change of changes) {
                if (change.type !== 'dimensions' || !change.dimensions) continue
                next.set(change.id, change.dimensions.height)
              }
              setHeights(next)
            }}
            onMoveStart={() => {
              // A menu does not move with the button it belongs to.
              for (const menu of frame.current?.querySelectorAll<HTMLElement>(
                ':popover-open',
              ) ?? []) {
                menu.hidePopover()
              }
            }}
            onPointerDownCapture={() => {
              pressed.current = performance.now()
            }}
            onMouseDownCapture={() => {
              pressed.current = performance.now()
            }}
            onFocusCapture={(event) => {
              // What is pressed must not move away before it is a click.
              if (performance.now() - pressed.current < 250) return
              if (event.target.closest('[role="menu"]')) return
              const id = event.target.closest('[data-id]')
              if (id) reveal(id.getAttribute('data-id') ?? '')
            }}
          >
            <Background gap={24} />
          </ReactFlow>
        </Drawing>
      ) : null}
    </div>
  )
}

export function FlowCanvas(props: CanvasProps) {
  return (
    <ReactFlowProvider>
      <CanvasView {...props} />
    </ReactFlowProvider>
  )
}
