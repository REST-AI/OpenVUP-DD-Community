import { expect, type Locator } from '@playwright/test'

export async function openChoice(field: Locator) {
  const page = field.page()
  const trigger = field.and(page.getByRole('combobox'))
  await trigger.click()
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  const menu = page.getByRole('listbox').and(page.locator(`[id=${JSON.stringify(await trigger.getAttribute('aria-controls'))}]`))
  await expect(menu).toBeVisible()
  return menu
}

export async function choose(field: Locator, value: string | { label: string }) {
  const menu = await openChoice(field)
  if (typeof value === 'string') {
    await menu.locator(`[role="option"][data-value=${JSON.stringify(value)}]`).click()
  } else {
    await menu.getByRole('option', { name: value.label, exact: true }).click()
  }
  await expect(menu).toBeHidden()
  await expect(field).toHaveAttribute('aria-expanded', 'false')
  if (typeof value === 'string') await expect(field).toHaveAttribute('data-choice', value)
  else await expect(field).toContainText(value.label)
}
