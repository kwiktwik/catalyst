import {
  Navigate,
  type RouteObject,
  useLocation,
  useParams,
} from 'react-router'
import { GuestOnly, RequireAuth } from './auth'
import { AgentsPage } from './pages/Agents'
import { ApprovalPage } from './pages/Approval'
import { ChannelEditPage, ChannelsPage, ConnectPage } from './pages/Channels'
import { EventsPage } from './pages/Events'
import { FlowPage } from './pages/Flow'
import { FlowsOnly, FlowsPage, NewFlowPage } from './pages/Flows'
import { HomePage } from './pages/Home'
import { KeysPage, NewKeyPage } from './pages/Keys'
import { LoginPage, LoginReturnPage } from './pages/Login'
import { MessagesPage } from './pages/Messages'
import { PeoplePage } from './pages/People'
import { PersonPage } from './pages/Person'
import { ProductLayout } from './pages/Product'
import { ProductsPage } from './pages/Products'
import { RulePage } from './pages/Rule'
import { RulesPage } from './pages/Rules'
import { RuleTestPage } from './pages/RuleTest'
import { SettingsLayout, SettingsPage } from './pages/Settings'

/** An address that moved: goes to the new one and keeps the query. */
function Moved({ to }: { to: string }) {
  const { search, hash } = useLocation()
  return <Navigate to={{ pathname: to, search, hash }} replace />
}

function MovedPerson() {
  const { userId = '' } = useParams()
  return <Moved to={`../people/${encodeURIComponent(userId)}`} />
}

export const routes: RouteObject[] = [
  {
    element: <GuestOnly />,
    children: [
      { path: '/login', element: <LoginPage /> },
      { path: '/login/return/:provider', element: <LoginReturnPage /> },
      { path: '/signup', element: <Navigate to="/login" replace /> },
    ],
  },
  {
    element: <RequireAuth />,
    children: [
      { path: '/', element: <Navigate to="/products" replace /> },
      { path: '/products', element: <ProductsPage /> },
      {
        path: '/products/:productId',
        element: <ProductLayout />,
        children: [
          { index: true, element: <Navigate to="home" replace /> },
          { path: 'home', element: <HomePage /> },
          { path: 'rules', element: <RulesPage /> },
          { path: 'rules/new', element: <RulePage /> },
          { path: 'rules/:ruleId', element: <RulePage /> },
          { path: 'rules/:ruleId/test', element: <RuleTestPage /> },
          {
            path: 'flows',
            element: <FlowsOnly />,
            children: [
              { index: true, element: <FlowsPage /> },
              { path: 'new', element: <NewFlowPage /> },
              { path: ':flowId', element: <FlowPage /> },
            ],
          },
          // One element, so opening a message keeps the list behind it.
          { path: 'messages/:deliveryId?', element: <MessagesPage /> },
          { path: 'people', element: <PeoplePage /> },
          { path: 'people/:userId', element: <PersonPage /> },
          { path: 'events', element: <EventsPage /> },
          { path: 'channels', element: <ChannelsPage /> },
          { path: 'channels/new', element: <ConnectPage /> },
          { path: 'channels/new/:kind', element: <ConnectPage /> },
          { path: 'channels/:channelId/edit', element: <ChannelEditPage /> },
          { path: 'agents', element: <AgentsPage /> },
          { path: 'approvals/:approvalId', element: <ApprovalPage /> },
          {
            path: 'settings',
            element: <SettingsLayout />,
            children: [
              { index: true, element: <SettingsPage /> },
              { path: 'keys', element: <KeysPage /> },
              { path: 'keys/new', element: <NewKeyPage /> },
            ],
          },
          // Where these screens were before the redesign.
          { path: 'setup', element: <Moved to="../home" /> },
          { path: 'activity', element: <Moved to="../messages" /> },
          { path: 'keys', element: <Moved to="../settings/keys" /> },
          { path: 'users/:userId', element: <MovedPerson /> },
        ],
      },
    ],
  },
  { path: '*', element: <Navigate to="/" replace /> },
]
