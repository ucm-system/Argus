import { expect, test } from '@playwright/test'
import {
  addJsonlRecord,
  ensureJsonlRecord,
  jsonlRecords,
  parseJsonlDocument,
  removeJsonlRecord,
  serializeJsonlDocument,
  updateJsonlRecord,
} from '../src/lib/jsonl-records'
import { formatJsonl, validateJsonlInput } from '../src/lib/input-validate'
import { normalizeRunner } from '../src/api/normalize'

test('JSONL 文档：未编辑时逐字节保留 CRLF、注释、空行、未知字段和尾随换行', () => {
  const text = '# 保留注释\r\n\r\n{"dataset":"/a","unknown":{"x":1}}\r\n{"dataset":"/b","note":""}\r\n'
  const parsed = parseJsonlDocument(text)
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  expect(serializeJsonlDocument(parsed.document)).toBe(text)
  expect(formatJsonl(text).keptInvalid).toBe(0)
  expect(validateJsonlInput(text, [])).toEqual([])
})

test('JSONL 文档：只序列化被编辑记录，其他记录与注释原文不变', () => {
  const text = '# groups\r\n{"dataset":"/a", "limit": 1}\r\n\r\n{"dataset":"/b","enabled":false}\r\n'
  const parsed = parseJsonlDocument(text)
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  const second = jsonlRecords(parsed.document)[1]!
  const next = updateJsonlRecord(parsed.document, second.id, { ...second.value, limit: 0 })
  expect(serializeJsonlDocument(next)).toBe(
    '# groups\r\n{"dataset":"/a", "limit": 1}\r\n\r\n{"dataset":"/b","enabled":false,"limit":0}\r\n',
  )
})

test('JSONL 文档：编辑一个字段不改变同记录未编辑的 int64、高精度小数和超大指数', () => {
  const text = '{"dataset":"/a","unknown":9007199254740993,"nested":{"decimal":2.370,"big":2.3e+500}}'
  const parsed = parseJsonlDocument(text)
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  const record = jsonlRecords(parsed.document)[0]!
  const next = updateJsonlRecord(parsed.document, record.id, { ...record.value, dataset: '/changed' })
  expect(serializeJsonlDocument(next)).toBe(
    '{"dataset":"/changed","unknown":9007199254740993,"nested":{"decimal":2.370,"big":2.3e+500}}',
  )
})

test('JSONL 文档：空输入的虚拟必填表单不落原文，实际编辑才生成记录', () => {
  const parsed = parseJsonlDocument('')
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  const document = ensureJsonlRecord(parsed.document)
  const record = jsonlRecords(document)[0]!
  expect(record.virtual).toBe(true)
  expect(serializeJsonlDocument(document)).toBe('')

  const edited = updateJsonlRecord(document, record.id, { dataset: '', enabled: false, limit: 0 })
  expect(serializeJsonlDocument(edited)).toBe('{"dataset":"","enabled":false,"limit":0}')
})

test('JSONL 文档：新增/删除记录保序，删除最后一条后只保留 trivia', () => {
  const parsed = parseJsonlDocument('# c\n{"n":1}\n{"n":2}')
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  const added = addJsonlRecord(parsed.document)
  expect(serializeJsonlDocument(added.document)).toBe('# c\n{"n":1}\n{"n":2}\n{}')
  expect(jsonlRecords(added.document).map((record) => serializeJsonlDocument({ ...added.document, nodes: [record] }))).toEqual([
    '{"n":1}\n',
    '{"n":2}\n',
    '{}',
  ])

  const second = jsonlRecords(added.document)[1]!
  const removed = removeJsonlRecord(added.document, second.id)
  expect(serializeJsonlDocument(removed)).toBe('# c\n{"n":1}\n{}')

  const withoutFirst = removeJsonlRecord(removed, jsonlRecords(removed)[0]!.id)
  const withoutRecords = removeJsonlRecord(withoutFirst, jsonlRecords(withoutFirst)[0]!.id)
  expect(serializeJsonlDocument(withoutRecords)).toBe('# c\n')
})

test('JSONL 文档：非法 JSON、顶层数组和跨行对象均拒绝静默结构化', () => {
  expect(parseJsonlDocument('{"a":1,\n"b":2}').ok).toBe(false)
  expect(parseJsonlDocument('[{"a":1}]').ok).toBe(false)
  expect(parseJsonlDocument('2.370').ok).toBe(false)
  expect(parseJsonlDocument('null').ok).toBe(false)
})

const datasetParameters = [{ name: 'dataset', type: 'string', required: true }]

test('JSONL 基数：单条模式下空白与注释不计数，0 条或 1 条均合法', () => {
  expect(validateJsonlInput('# 注释\n\n{"dataset":"/a"}\n# 尾注释\n', datasetParameters, 'single')).toEqual([])
  expect(validateJsonlInput('{"dataset":"/a"}', datasetParameters, 'single')).toEqual([])
  expect(validateJsonlInput('', datasetParameters, 'single')).toEqual([])
  expect(validateJsonlInput('# 注释\n\n', datasetParameters, 'single')).toEqual([])
})

test('JSONL 基数：单条模式只在第二条有效记录所在行报一条 cardinality issue', () => {
  const text = '# 注释\n\n{"dataset":"/a"}\n\n# 第二条\n{"dataset":"/b"}\n{"dataset":"/c"}'
  expect(validateJsonlInput(text, datasetParameters, 'single')).toEqual([
    {
      line: 6,
      kind: 'cardinality',
      message: '该 Runner 仅接受单条记录；第 6 行是多余的第二条记录（input_cardinality: single）',
    },
  ])
})

test('JSONL 基数：单条模式的 cardinality issue 与原有 required/type 校验并存', () => {
  const issues = validateJsonlInput('{"dataset":"/a"}\n{"dataset":2}', datasetParameters, 'single')
  expect(issues).toContainEqual({
    line: 2,
    kind: 'cardinality',
    message: '该 Runner 仅接受单条记录；第 2 行是多余的第二条记录（input_cardinality: single）',
  })
  expect(issues).toContainEqual({
    line: 2,
    field: 'dataset',
    kind: 'type',
    message: '字段 dataset 期望 string，实际 number',
  })
})

test('JSONL 基数：缺省 / multi 模式允许多条记录', () => {
  const text = '{"dataset":"/a"}\n{"dataset":"/b"}'
  expect(validateJsonlInput(text, datasetParameters)).toEqual([])
  expect(validateJsonlInput(text, datasetParameters, 'multi')).toEqual([])
})

test('Runner 归一：input_cardinality 缺省与未知值按 multi，仅显式 single 收窄', () => {
  expect(normalizeRunner({ name: 'old', version: '1.0.0' }).input_cardinality).toBe('multi')
  expect(normalizeRunner({ name: 'bad', input_cardinality: 'many' }).input_cardinality).toBe('multi')
  expect(normalizeRunner({ name: 'single', input_cardinality: 'single' }).input_cardinality).toBe('single')
  expect(normalizeRunner({ name: 'multi', input_cardinality: 'multi' }).input_cardinality).toBe('multi')
})
