import { Navigate, type RouteObject } from 'react-router'
import { GuestOnly, RequireAuth } from './auth'
import { ChannelsPage } from './pages/Channels'
import { EventsPage } from './pages/Events'
import { KeysPage } from './pages/Keys'
import { LoginPage } from './pages/Login'
import { ProductLayout } from './pages/Product'
import { ProductsPage } from './pages/Products'
import { SignupPage } from './pages/Signup'
import { UserPage } from './pages/User'

export const routes: RouteObject[] = [
  {
    element: <GuestOnly />,
    children: [
      { path: '/login', element: <LoginPage /> },
      { path: '/signup', element: <SignupPage /> },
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
          { index: true, element: <Navigate to="keys" replace /> },
          { path: 'keys', element: <KeysPage /> },
          { path: 'events', element: <EventsPage /> },
          { path: 'channels', element: <ChannelsPage /> },
          { path: 'users/:userId', element: <UserPage /> },
        ],
      },
    ],
  },
  { path: '*', element: <Navigate to="/" replace /> },
]
