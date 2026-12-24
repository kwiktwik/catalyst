/** Addresses more than one screen links to. */

export function personPath(productId: string, userId: string): string {
  return `/products/${productId}/people/${encodeURIComponent(userId)}`
}

/** `/messages`, or with a message's id that message open over the list. */
export function messagePath(productId: string, deliveryId?: string): string {
  const list = `/products/${productId}/messages`
  return deliveryId ? `${list}/${encodeURIComponent(deliveryId)}` : list
}
