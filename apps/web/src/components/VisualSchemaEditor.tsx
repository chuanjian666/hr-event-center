import { useState } from 'react'
import { Alert, App, Button, Checkbox, Form, Input, Modal, Select, Space, Tabs } from 'antd'
import { PlusOutlined } from '@ant-design/icons'
import { compileSchema, type JsonObject, type Schema } from '@hrmc/shared'
import { Confirm, DataTable, errorText, opts, parseObject, pretty, required } from './ui'

interface Field {
  id: string
  type: string
  description: string
  required: boolean
  pii: boolean
  choices: string[]
}
function flatten(node: Schema, prefix = ''): Field[] {
  return Object.entries(node.properties ?? {}).flatMap(([name, field]) => {
    const id = prefix + name
    const row = {
      id,
      type: field.enum ? 'enum' : (field.type ?? 'string'),
      description: field.description ?? '',
      required: !!node.required?.includes(name),
      pii: !!field['x-pii'],
      choices: field.enum?.map(String) ?? [],
    }
    return [row, ...flatten(field.items ?? field, id + (field.items ? '[].' : '.'))]
  })
}
function locate(root: Schema, path: string, create = false) {
  const keys = path.split('.')
  const name = keys.pop()!
  const allowed = (key: string) =>
    /^[A-Za-z_][\w-]*$/.test(key) && !['__proto__', 'prototype', 'constructor'].includes(key)
  if (!allowed(name)) throw new Error('字段名无效')
  let parent = root
  for (const part of keys) {
    const array = part.endsWith('[]')
    const key = array ? part.slice(0, -2) : part
    if (!allowed(key)) throw new Error('路径分段无效')
    parent.properties ??= {}
    if (!Object.hasOwn(parent.properties, key)) {
      if (!create) throw new Error('找不到父字段')
      parent.properties[key] = array
        ? { type: 'array', items: { type: 'object', properties: {} } }
        : { type: 'object', properties: {} }
    }
    const child: Schema = parent.properties[key]
    if (array && child.type !== 'array') throw new Error('父字段不是数组')
    if (array && !child.items) child.items = { type: 'object' }
    parent = array ? child.items! : child
    if (parent.type !== 'object') throw new Error('父字段应为 object 类型')
  }
  parent.properties ??= {}
  return { parent, name }
}
function removeField(schema: Schema, id: string) {
  const { parent, name } = locate(schema, id)
  delete parent.properties![name]
  if (parent.required) parent.required = parent.required.filter((k) => k !== name)
}
export function VisualSchemaEditor({
  schema,
  sample,
  onChange,
  onValid,
}: {
  schema: Schema
  sample: JsonObject
  onChange: (schema: Schema, sample: JsonObject) => void
  onValid: (valid: boolean) => void
}) {
  const [raw, setRaw] = useState(pretty(schema))
  const [sampleRaw, setSampleRaw] = useState(pretty(sample))
  const [schemaError, setSchemaError] = useState('')
  const [sampleError, setSampleError] = useState('')
  const [editing, setEditing] = useState<Field | 'new'>()
  const [form] = Form.useForm<Field>()
  const type = Form.useWatch('type', form)
  const { message } = App.useApp()
  function update(next: Schema) {
    setRaw(pretty(next))
    setSchemaError('')
    onValid(!sampleError)
    onChange(next, sample)
  }
  function start(row?: Field) {
    form.resetFields()
    form.setFieldsValue(
      row ?? { id: '', type: 'string', required: false, pii: false, description: '', choices: [] }
    )
    setEditing(row ?? 'new')
  }
  function save(row: Field) {
    try {
      const next = structuredClone(schema)
      let previous: Schema | undefined
      if (editing && editing !== 'new') {
        const old = locate(next, editing.id)
        previous = old.parent.properties![old.name]
        if (row.id.startsWith(editing.id + '.') || row.id.startsWith(editing.id + '[].'))
          throw new Error('字段不能移入自身')
        removeField(next, editing.id)
      }
      const { parent, name } = locate(next, row.id.trim(), true)
      if (Object.hasOwn(parent.properties!, name)) throw new Error('字段路径已存在')
      const node: Schema =
        previous && editing && editing !== 'new' && editing.type === row.type
          ? previous
          : { type: row.type === 'enum' ? 'string' : row.type }
      if (row.type === 'array') node.items ??= { type: 'object', properties: {} }
      if (row.type === 'object') node.properties ??= {}
      if (row.type === 'enum') node.enum = row.choices
      node.description = row.description
      node['x-pii'] = !!row.pii
      parent.properties![name] = node
      if (row.required) parent.required = [...(parent.required ?? []), name]
      compileSchema(next)
      update(next)
      setEditing(undefined)
      void message.success('字段草稿已更新')
    } catch (e) {
      void message.error(errorText(e))
    }
  }
  const err = (msg: string) => msg && <Alert type="error" showIcon message={msg} />
  return (
    <>
      <Tabs
        items={[
          {
            key: 'fields',
            label: '可视化字段',
            children: (
              <>
                {err(schemaError)}
                <DataTable
                  rows={flatten(schema)}
                  placeholder="搜索字段路径"
                  filter={{
                    label: '全部类型',
                    values: ['string', 'number', 'boolean', 'enum', 'object', 'array'],
                    get: (r) => r.type,
                  }}
                  extra={
                    <Button size="small" icon={<PlusOutlined />} disabled={!!schemaError} onClick={() => start()}>
                      添加字段
                    </Button>
                  }
                  columns={[
                    { title: '字段路径', dataIndex: 'id', className: 'mono' },
                    { title: '类型', dataIndex: 'type' },
                    { title: '必填', render: (_, r) => (r.required ? '是' : '否') },
                    { title: 'PII', render: (_, r) => (r.pii ? '敏感' : '—') },
                    { title: '业务说明', dataIndex: 'description' },
                    {
                      title: '操作',
                      render: (_, r) => (
                        <Space size={0}>
                          <Button type="link" size="small" disabled={!!schemaError} onClick={() => start(r)}>
                            编辑
                          </Button>
                          {!schemaError && (
                            <Confirm
                              title="删除字段及其子字段？"
                              danger
                              onConfirm={() => {
                                const next = structuredClone(schema)
                                removeField(next, r.id)
                                update(next)
                                void message.success('字段已移除')
                              }}
                            >
                              删除
                            </Confirm>
                          )}
                        </Space>
                      ),
                    },
                  ]}
                />
              </>
            ),
          },
          {
            key: 'schema',
            label: 'JSON Schema',
            children: (
              <>
                {err(schemaError)}
                <Input.TextArea
                  aria-label="JSON Schema"
                  className="json-input"
                  rows={18}
                  value={raw}
                  onChange={(e) => {
                    setRaw(e.target.value)
                    try {
                      const next = parseObject(e.target.value) as Schema
                      if (next.type !== 'object') throw new Error('根 Schema 需要 object 类型')
                      compileSchema(next)
                      onChange(next, sample)
                      setSchemaError('')
                      onValid(!sampleError)
                    } catch (error) {
                      setSchemaError(errorText(error))
                      onValid(false)
                    }
                  }}
                />
              </>
            ),
          },
          {
            key: 'sample',
            label: '示例 Payload',
            children: (
              <>
                {err(sampleError)}
                <Input.TextArea
                  aria-label="示例 Payload"
                  className="json-input"
                  rows={16}
                  value={sampleRaw}
                  onChange={(e) => {
                    setSampleRaw(e.target.value)
                    try {
                      onChange(schema, parseObject(e.target.value))
                      setSampleError('')
                      onValid(!schemaError)
                    } catch (error) {
                      setSampleError(errorText(error))
                      onValid(false)
                    }
                  }}
                />
              </>
            ),
          },
        ]}
      />
      <Modal
        title={editing === 'new' ? '添加字段' : '编辑字段'}
        open={!!editing}
        onCancel={() => setEditing(undefined)}
        onOk={() => form.submit()}
        forceRender
      >
        <Form form={form} layout="vertical" onFinish={save}>
          <Form.Item label="字段路径" name="id" rules={required}>
            <Input placeholder="employees[].empId" />
          </Form.Item>
          <Form.Item label="字段类型" name="type" rules={required}>
            <Select options={opts(['string', 'number', 'boolean', 'enum', 'object', 'array'])} />
          </Form.Item>
          {type === 'enum' && (
            <Form.Item label="枚举成员" name="choices" rules={required}>
              <Select mode="tags" />
            </Form.Item>
          )}
          <Form.Item label="业务说明" name="description">
            <Input />
          </Form.Item>
          <Space>
            <Form.Item name="required" valuePropName="checked">
              <Checkbox>必填</Checkbox>
            </Form.Item>
            <Form.Item name="pii" valuePropName="checked">
              <Checkbox>PII 敏感字段</Checkbox>
            </Form.Item>
          </Space>
        </Form>
      </Modal>
    </>
  )
}
