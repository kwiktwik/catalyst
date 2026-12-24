import {
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { createBrowserRouter, RouterProvider } from 'react-router'
import { routes } from './App'
import { onApiError } from './auth'
import { ConfirmProvider, ToastProvider } from './ui'
import './styles.css'

const queryClient: QueryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (error) => onApiError(queryClient, error),
  }),
  mutationCache: new MutationCache({
    onError: (error) => onApiError(queryClient, error),
  }),
  defaultOptions: { queries: { retry: false } },
})

const router = createBrowserRouter(routes)

const root = document.getElementById('root')
if (!root) throw new Error('The page is missing its root element.')

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <ConfirmProvider>
          <RouterProvider router={router} />
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
)
