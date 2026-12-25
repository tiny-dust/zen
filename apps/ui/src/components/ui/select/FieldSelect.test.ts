import { mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import { Select } from '.'
import FieldSelect from './FieldSelect.vue'

it('shows the placeholder when no eligible model is selected', () => {
  const wrapper = mount(FieldSelect, { props: { options: [], disabled: true, placeholder: 'Choose a model' } })
  expect(wrapper.get('[role=combobox]').text()).toBe('Choose a model')
  wrapper.unmount()
})

it('distinguishes empty paths, automatic choices, boolean, string and numeric values', async () => {
  const options = ['',undefined,false,0,'0',true,1].map((value,i) => ({ value, label:'选项'+i, disabled:i===6 }))
  const update = vi.fn()
  const wrapper = mount(FieldSelect, { props: { options, modelValue: '', 'onUpdate:modelValue': update }, attrs: {'aria-label':'范围'} })
  expect(wrapper.get('[role=combobox]').text()).toBe('选项0')
  expect(wrapper.get('[role=combobox]').attributes('aria-label')).toBe('范围')
  const select = wrapper.getComponent(Select)
  for (const [i, { value }] of options.entries()) {
    await wrapper.setProps({ modelValue:value })
    expect(wrapper.get('[role=combobox]').text()).toBe('选项'+i)
    select.vm.$emit('update:modelValue',select.props('modelValue'))
    if (i<6) expect(update).toHaveBeenLastCalledWith(value)
  }
  expect(update).toHaveBeenCalledTimes(6)
  await wrapper.setProps({ modelValue:'', disabled:true })
  select.vm.$emit('update:modelValue',select.props('modelValue'))
  expect(update).toHaveBeenCalledTimes(6)
  wrapper.unmount()
})
