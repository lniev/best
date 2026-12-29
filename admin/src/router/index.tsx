import { createBrowserRouter } from 'react-router'
import SessionGate from '@/router/SessionGate'
import ModelsRoute from '@/router/ModelsRoute'
import HomePage from '@/pages/HomePage'
import NotFoundPage from '@/pages/NotFoundPage'

export const router = createBrowserRouter([
  { path: '/login', element: <SessionGate login /> },
  {
    path: '/',
    Component: SessionGate,
    children: [
      { index: true, Component: HomePage },
      { path: 'models', Component: ModelsRoute },
      { path: '*', Component: NotFoundPage },
    ],
  },
])
