import { useState } from 'react'
import { Alert, App, Button, Checkbox, Form, Input, Modal, Radio, Select, Space, Tabs } from 'antd'
import { PlusOutlined } from '@ant-design/icons'
import {
  compileSchema,
  inferSchemaFromJson,
  isValidSchemaFieldName,
  type InferMode,
  type JsonObject,
  type Schema,
} from '@hrmc/shared'
import { Confirm, DataTable, errorText, opts, parseObject, pretty, required } from './ui'

interface Field {
  id: string
  type: string
  description: string
  required: boolean
  choices: string[]
}
function flatten(node: Schema, prefix = ''): Field[] {
  if (node.items) return flatten(node.items, prefix + '[]')
  return Object.entries(node.properties ?? {}).flatMap(([name, field]) => {
    const id = prefix ? prefix + '.' + name : name
    const row = {
      id,
      type: field.enum ? 'enum' : (field.type ?? 'string'),
      description: field.description ?? '',
      required: !!node.required?.includes(name),
      choices: field.enum?.map(String) ?? [],
    }
    return [row, ...flatten(field, id)]
  })
}
function locate(root: Schema, path: string, create = false) {
  const keys = path.split('.')
  const name = keys.pop()!
  if (!isValidSchemaFieldName(name)) throw new Error('字段名无效')
  let parent = root
  for (const part of keys) {
    const [key, ...dimensions] = part.split('[]')
    if (!isValidSchemaFieldName(key) || dimensions.some(Boolean)) throw new Error('路径分段无效')
    parent.properties ??= {}
    if (!Object.hasOwn(parent.properties, key)) {
      if (!create) throw new Error('找不到父字段')
      parent.properties[key] = { type: dimensions.length ? 'array' : 'object' }
    }
    parent = parent.properties[key]
    for (const index of dimensions.keys()) {
      if (parent.type !== 'array' && !(parent.type === undefined && parent.items)) throw new Error('父字段不是数组')
      parent.items ??= { type: index + 1 < dimensions.length ? 'array' : 'object' }
      parent = parent.items
    }
    if (parent.type !== 'object' && !(parent.type === undefined && parent.properties))
      throw new Error('父字段应为 object 类型')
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
  const [inferText, setInferText] = useState<string>()
  const [inferMode, setInferMode] = useState<InferMode>('replace')
  const [syncSample, setSyncSample] = useState(true)
  const [inferError, setInferError] = useState('')
  const [form] = Form.useForm<Field>()
  const type = Form.useWatch('type', form)
  const { message } = App.useApp()
  function update(next: Schema, nextSample?: JsonObject) {
    setRaw(pretty(next))
    setSchemaError('')
    if (nextSample) {
      setSampleRaw(pretty(nextSample))
      setSampleError('')
    }
    onValid(!!nextSample || !sampleError)
    onChange(next, nextSample ?? sample)
  }
  function startInference() {
    setInferMode('replace')
    setSyncSample(true)
    setInferError('')
    setInferText('')
  }
  function applyInference() {
    try {
      const parsed = parseObject(inferText ?? '')
      const next = inferSchemaFromJson(parsed, { mode: inferMode, existing: schemaError ? undefined : schema })
      compileSchema(next)
      update(next, syncSample ? parsed : undefined)
      setInferText(undefined)
      void message.success(`参数定义已更新，共 ${flatten(next).length} 个字段，可继续补充编辑`)
    } catch (error) {
      setInferError(error instanceof SyntaxError ? 'JSON 格式有误，请检查引号、逗号和括号' : errorText(error))
    }
  }
  function start(row?: Field) {
    form.resetFields()
    form.setFieldsValue(row ?? { id: '', type: 'string', required: false, description: '', choices: [] })
    setEditing(row ?? 'new')
  }
  function save(row: Field) {
    try {
      const next = structuredClone(schema)
      let previous: Schema | undefined
      if (editing && editing !== 'new') {
        const old = locate(next, editing.id)
        previous = old.parent.properties![old.name]
        if (row.id.startsWith(editing.id + '.') || row.id.startsWith(editing.id + '[]'))
          throw new Error('字段不能移入自身')
        removeField(next, editing.id)
      }
      const { parent, name } = locate(next, row.id, true)
      if (Object.hasOwn(parent.properties!, name)) throw new Error('字段路径已存在')
      const node: Schema =
        previous && editing && editing !== 'new' && editing.type === row.type
          ? previous
          : { type: row.type === 'enum' ? 'string' : row.type }
      if (row.type === 'string') node.type ??= 'string'
      if (row.type === 'array') node.items ??= { type: 'object', properties: {} }
      if (row.type === 'object') node.properties ??= {}
      if (row.type === 'enum') node.enum = row.choices
      node.description = row.description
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
                  pagination={false}
                  placeholder="搜索字段路径"
                  filter={{
                    label: '全部类型',
                    values: ['string', 'number', 'boolean', 'enum', 'object', 'array'],
                    get: (r) => r.type,
                  }}
                  extra={
                    <Space>
                      <Button size="small" onClick={startInference}>从 JSON 示例生成</Button>
                      <Button size="small" icon={<PlusOutlined />} disabled={!!schemaError} onClick={() => start()}>
                        添加字段
                      </Button>
                    </Space>
                  }
                  columns={[
                    { title: '字段路径', dataIndex: 'id', className: 'mono' },
                    { title: '类型', dataIndex: 'type' },
                    { title: '必填', render: (_, r) => (r.required ? '是' : '否') },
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
        title="从 JSON 示例生成参数定义"
        open={inferText !== undefined}
        onCancel={() => setInferText(undefined)}
        onOk={applyInference}
        okText="确认生成"
      >
        <Form layout="vertical" component="div">
          <Form.Item
            label="JSON 示例"
            htmlFor="infer-json"
            extra={<Button type="link" size="small" onClick={() => setInferText(sampleRaw)}>载入当前示例</Button>}
          >
            <Input.TextArea
              id="infer-json"
              className="json-input"
              placeholder="粘贴 JSON 对象文本"
              rows={8}
              value={inferText ?? ''}
              onChange={(e) => setInferText(e.target.value)}
            />
          </Form.Item>
          <Form.Item
            label="生成方式"
            extra={inferMode === 'replace' ? '保留同名字段的业务说明' : '保留已有字段，新增字段默认为非必填'}
          >
            <Radio.Group value={inferMode} onChange={(e) => setInferMode(e.target.value)}>
              <Radio value="replace">覆盖当前字段</Radio>
              <Radio value="merge" disabled={!!schemaError}>合并补充字段</Radio>
            </Radio.Group>
          </Form.Item>
          <Form.Item>
            <Checkbox checked={syncSample} onChange={(e) => setSyncSample(e.target.checked)}>
              同时更新示例 Payload
            </Checkbox>
          </Form.Item>
          {err(inferError)}
        </Form>
      </Modal>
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
          <Form.Item name="required" valuePropName="checked">
            <Checkbox>必填</Checkbox>
          </Form.Item>
        </Form>
      </Modal>
    </>
  )
}
