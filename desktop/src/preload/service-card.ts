import type { ServicePresentation } from '../main/local-host/prompt'
import { createIcon } from './review-style'

// Shared theme lives in review-style; only the service fields are built here.
export function renderServiceCard(heading: HTMLHeadingElement, text: HTMLPreElement, service: ServicePresentation, detail: string) {
  document.body.dataset.review = 'service'

  const head = document.createElement('header')
  const icon = createIcon('service')
  const meta = document.createElement('div')
  meta.className = 'sc-meta'
  const name = document.createElement('span')
  name.className = 'sc-name'
  name.setAttribute('data-service-name', '')
  name.textContent = service.name
  name.tabIndex = 0
  const port = document.createElement('span')
  port.setAttribute('data-service-port', '')
  port.textContent = `端口 ${service.port}`
  meta.append(name, port)
  const title = document.createElement('div')
  title.className = 'review-title'
  title.append(heading, meta)
  head.append(icon, title)

  const body = document.createElement('section')
  body.className = 'sc-body'
  const dirField = document.createElement('div')
  dirField.className = 'sc-field'
  const dirLabel = document.createElement('span')
  dirLabel.className = 'sc-label'
  dirLabel.textContent = '工作目录'
  const cwd = document.createElement('div')
  cwd.setAttribute('data-service-cwd', '')
  cwd.tabIndex = 0
  cwd.textContent = service.cwd
  dirField.append(dirLabel, cwd)

  const cmdField = document.createElement('div')
  cmdField.className = 'sc-field sc-command'
  const cmdLabel = document.createElement('span')
  cmdLabel.className = 'sc-label'
  cmdLabel.textContent = '启动命令'
  text.setAttribute('data-service-command', '')
  text.textContent = service.command
  cmdField.append(cmdLabel, text)
  body.append(dirField, cmdField)

  const note = document.createElement('p')
  note.className = 'sc-note'
  note.textContent = detail

  document.body.append(head, body, note)
}
