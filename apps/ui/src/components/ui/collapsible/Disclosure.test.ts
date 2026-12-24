import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import { Disclosure } from '.'

const slots = { summary: '查看明细', default: '<strong>内容</strong>' }

it('links the keyboard trigger to its panel and lazily mounts the body', async () => {
  const w = mount(Disclosure, { slots })
  const trigger = w.get('button')
  expect(trigger.attributes('type')).toBe('button')
  expect(trigger.attributes('aria-expanded')).toBe('false')
  expect(w.find('strong').exists()).toBe(false)
  await trigger.trigger('click')
  expect(trigger.attributes('aria-expanded')).toBe('true')
  expect(w.get('[data-slot="collapsible-content"]').attributes('id')).toBe(trigger.attributes('aria-controls'))
  expect(w.get('strong').text()).toBe('内容')
  await trigger.trigger('click')
  expect(trigger.attributes('aria-expanded')).toBe('false')
})

it('preserves input content on request and accepts externally controlled state', async () => {
  const w = mount(Disclosure, { props: { open: true, unmountOnHide: false }, slots })
  const trigger = w.get('button')
  await trigger.trigger('click')
  expect(w.emitted('update:open')).toEqual([[false]])
  await w.setProps({ open: false })
  expect(trigger.attributes('aria-expanded')).toBe('false')
  expect(w.get('strong').text()).toBe('内容')
})
