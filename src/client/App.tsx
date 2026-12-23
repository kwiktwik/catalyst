import { Navigate, type RouteObject } from 'react-router'
import { GuestOnly, RequireAuth } from './auth'
import { ActivityPage } from './pages/Activity'
import { ChannelsPage } from './pages/Channels'
import { EventsPage } from './pages/Events'
import { KeysPage } from './pages/Keys'
import { LoginPage, LoginReturnPage } from './pages/Login'
import { ProductLayout } from './pages/Product'
import { ProductsPage } from './pages/Products'
import { RulesPage } from './pages/Rules'
import { SettingsPage } from './pages/Settings'
import { SetupPage } from './pages/Setup'
import { UserPage } from './pages/User'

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
          { index: true, element: <Navigate to="setup" replace /> },
          { path: 'setup', element: <SetupPage /> },
          { path: 'keys', element: <KeysPage /> },
          { path: 'events', element: <EventsPage /> },
          { path: 'channels', element: <ChannelsPage /> },
          { path: 'rules', element: <RulesPage /> },
          { path: 'activity', element: <ActivityPage /> },
          { path: 'settings', element: <SettingsPage /> },
          { path: 'users/:userId', element: <UserPage /> },
        ],
      },
    ],
  },
  { path: '*', element: <Navigate to="/" replace /> },
]
