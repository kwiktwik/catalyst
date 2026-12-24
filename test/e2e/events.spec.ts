import { execFileSync } from 'node:child_process'
import { createProduct, expect, logIn, test } from './helpers'
import { createWriteKey, eventRows } from './ingest'

test('R1: the curl on the empty Events screen, with a real key, answers 202 and the event shows after Refresh within 10 seconds', async ({
  page,
}) => {
  await logIn(page)
  const productId = await createProduct(page, 'Shop')
  const key = await createWriteKey(page, productId)

  await page.getByRole('link', { name: 'Events', exact: true }).click()
  await expect(
    page.getByRole('heading', { name: 'No events yet' }),
  ).toBeVisible()
  const command =
    (await page.locator('pre', { hasText: 'curl' }).textContent()) ?? ''
  expect(command).toContain(`${new URL(page.url()).origin}/v1/track`)

  // The command exactly as shown, with the key in place of the placeholder.
  const out = execFileSync(
    'sh',
    ['-c', `${command.replace('YOUR_WRITE_KEY', key)} -s -w '\\n%{http_code}'`],
    { encoding: 'utf8' },
  )
  const [json, status] = out.trim().split('\n')
  expect(status).toBe('202')
  expect(JSON.parse(json ?? '')).toEqual({
    ok: true,
    event_id: 'signed_up:u_1',
  })

  const sentAt = Date.now()
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(eventRows(page)).toHaveCount(1, { timeout: 1_000 })
  }).toPass({ timeout: 10_000 })
  expect(Date.now() - sentAt).toBeLessThan(10_000)

  const row = eventRows(page).first()
  await expect(row).toContainText('signed_up')
  await expect(row).toContainText('u_1')
  await row.click()
  await expect(
    page.getByRole('dialog').getByText('signed_up:u_1'),
  ).toBeVisible()
  await expect(page.getByText('Occurred at')).toBeVisible()
  await expect(page.getByText('Received at')).toBeVisible()
})
