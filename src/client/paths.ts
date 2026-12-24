import { useLocation } from 'react-router'

/** Addresses more than one screen links to. */

export function personPath(productId: string, userId: string): string {
  return `/products/${productId}/people/${encodeURIComponent(userId)}`
}

/** `/messages`, or with a message's id that message open over the list. */
export function messagePath(productId: string, deliveryId?: string): string {
  const list = `/products/${productId}/messages`
  return deliveryId ? `${list}/${encodeURIComponent(deliveryId)}` : list
}

export function homePath(productId: string): string {
  return `/products/${productId}/home`
}

/** The `state` of a link on Home, so the screen it opens leads back there. */
export const fromHome = { fromHome: true }

/** Whether a button on Home opened this screen. */
export function useFromHome(): boolean {
  const { state } = useLocation()
  return (state as { fromHome?: boolean } | null)?.fromHome === true
}
