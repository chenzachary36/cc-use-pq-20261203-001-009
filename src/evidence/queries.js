import { found } from '../fault.js'

export function caseRow(store, scope) {
  return found(store.get('SELECT * FROM cases WHERE project = ? AND case_id = ?', ...caseKey(scope)),
    '未找到成果档案')
}

export function revisionRow(store, scope) {
  return found(store.get('SELECT * FROM revisions WHERE project = ? AND case_id = ? AND revision = ?',
    ...revisionKey(scope)), '未找到成果版本')
}

export function itemRow(store, scope) {
  return found(store.get(`SELECT * FROM items WHERE project = ? AND case_id = ? AND revision = ? AND item_id = ?`,
    ...itemKey(scope)), '未找到材料')
}

export function itemRows(store, scope) {
  return store.all(`SELECT * FROM items WHERE project = ? AND case_id = ? AND revision = ? ORDER BY item_id`,
    ...revisionKey(scope))
}

export const caseKey = ({ project, caseId }) => [project, caseId]
export const revisionKey = ({ project, caseId, revision }) => [project, caseId, revision]
export const itemKey = ({ project, caseId, revision, itemId }) => [project, caseId, revision, itemId]

export const revisionSubject = scope => `${scope.caseId}/${scope.revision}`
export const itemSubject = scope => `${revisionSubject(scope)}/${scope.itemId}`
