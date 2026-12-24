/// <reference lib="dom" />
import AxeBuilder from '@axe-core/playwright'
import type { Page } from '@playwright/test'
import { expect } from './helpers'

/** What every screen has to pass (docs/SCREENS.md), at both sizes. */

export const sizes = [
  { name: 'laptop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
]

/** Takes a picture, and finds what is too wide, outside the screen or not accessible. */
export async function check(page: Page, screen: string, size: string) {
  await expect(page.locator('.animate-pulse')).toHaveCount(0)
  await page.screenshot({
    path: `test-results/screens/${size}-${screen.replaceAll(' ', '-')}.png`,
    // A full-page picture resizes the page, which closes an open menu.
    fullPage: (await page.getByRole('menu').count()) === 0,
  })
  const found = await page.evaluate(() => {
    const root = document.documentElement
    const modal = document.querySelector('dialog[open]')
    const wide = [root, ...(modal ? [modal] : [])]
      .filter((element) => element.scrollWidth > element.clientWidth)
      .map((element) => `${element.tagName} scrolls sideways`)
    if (wide.length > 0) {
      const last = [...document.querySelectorAll('body *')]
        .filter((el) => el.getBoundingClientRect().right > root.clientWidth + 1)
        .at(-1)
      wide.push(`because of: ${last?.outerHTML.slice(0, 300)}`)
    }
    const outside = [
      ...(modal ?? document).querySelectorAll(
        'a, button, input, select, textarea',
      ),
    ]
      .filter((element) => element.checkVisibility())
      .filter((element) => {
        const box = element.getBoundingClientRect()
        return box.left < 0 || box.right > root.clientWidth + 0.5
      })
      .map((element) => `outside the screen: ${element.outerHTML}`)
    return [...wide, ...outside]
  })
  expect(found, screen).toEqual([])

  const { violations } = await new AxeBuilder({ page }).analyze()
  expect(
    violations
      .filter(({ impact }) => impact === 'serious' || impact === 'critical')
      .map(({ id, nodes }) => `${id}: ${nodes.map((n) => n.html).join('\n')}`),
    screen,
  ).toEqual([])
}
