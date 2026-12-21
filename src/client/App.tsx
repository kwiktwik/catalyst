import { Navigate, type RouteObject } from 'react-router'
import { GuestOnly, RequireAuth } from './auth'
import { KeysPage } from './pages/Keys'
import { LoginPage, LoginReturnPage } from './pages/Login'
import { ProductLayout } from './pages/Product'
import { ProductsPage } from './pages/Products'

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
          { index: true, element: <Navigate to="keys" replace /> },
          { path: 'keys', element: <KeysPage /> },
        ],
      },
    ],
  },
  { path: '*', element: <Navigate to="/" replace /> },
]
