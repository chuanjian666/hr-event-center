import { Form, Input, InputNumber, Select, Switch } from 'antd'
import type { Schema } from '@hrmc/shared'

export function SchemaConfigForm({ schema, path = [] }: { schema: Schema; path?: string[] }) {
  return (
    <div className="schema-form">
      {Object.entries(schema.properties ?? {}).map(([key, field]) => {
        const name = [...path, key]
        const title = field.title ?? key
        if (field.type === 'object')
          return (
            <fieldset key={key}>
              <legend>{title}</legend>
              <SchemaConfigForm path={name} schema={field} />
            </fieldset>
          )
        const required = schema.required?.includes(key) ?? false
        const boolean = field.type === 'boolean'
        const control = field.enum ? (
          <Select options={field.enum.map((value) => ({ label: String(value), value: String(value) }))} />
        ) : boolean ? (
          <Switch />
        ) : field.type === 'number' || field.type === 'integer' ? (
          <InputNumber
            min={field.minimum}
            max={field.maximum}
            precision={field.type === 'integer' ? 0 : undefined}
          />
        ) : field.type === 'array' ? (
          <Select mode="tags" tokenSeparators={[',', '，']} placeholder="输入后按回车添加" />
        ) : ['password', 'secret'].includes(field.format ?? field.type ?? '') || field.writeOnly === true ? (
          <Input.Password autoComplete="new-password" />
        ) : (
          <Input />
        )
        return (
          <Form.Item
            key={key}
            name={name}
            label={title}
            preserve={false}
            initialValue={field.default}
            valuePropName={boolean ? 'checked' : 'value'}
            normalize={
              field.enum
                ? (v: string) => field.enum!.find((option) => String(option) === String(v))
                : field.type === 'string' && !required
                  ? (v: string | undefined) => (v === '' ? undefined : v)
                  : undefined
            }
            getValueProps={
              field.enum ? (v: unknown) => ({ value: v === undefined ? undefined : String(v) }) : undefined
            }
            extra={field.description}
            rules={[{ required, message: '请填写' + title }]}
          >
            {control}
          </Form.Item>
        )
      })}
    </div>
  )
}
