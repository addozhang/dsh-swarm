/**
 * Thin anti-corruption wrapper over `@deepseek-ai/dsh-client-ui-primitives`.
 *
 * All UI views under `src/client/views/` import atoms ONLY from this module so
 * zero `@deepseek-ai/*` imports leak into views. Each control checks at runtime
 * whether the DSH primitive is present (handles both DSH browser `PLATFORM_MODULES`
 * and standalone jsdom tests where the npm root resolves to the inert Host stub).
 */

import {
  forwardRef,
  useState,
  type ButtonHTMLAttributes,
  type ComponentType,
  type ReactNode,
} from 'react'
import * as DshPrimitives from '@deepseek-ai/dsh-client-ui-primitives'

function isRenderable(value: unknown): boolean {
  return typeof value === 'function' || (typeof value === 'object' && value !== null)
}

export type ButtonVariant = 'primary' | 'ghost' | 'outline' | 'toolbar'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: 'md' | 'sm'
  icon?: ReactNode
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'ghost', size = 'sm', icon, className, children, type = 'button', ...rest },
  ref,
) {
  if (isRenderable(DshPrimitives.Button)) {
    const DshButton = DshPrimitives.Button as unknown as ComponentType<
      ButtonProps & { ref?: React.Ref<HTMLButtonElement> }
    >
    return (
      <DshButton ref={ref} variant={variant} size={size} icon={icon} className={className} type={type} {...rest}>
        {children}
      </DshButton>
    )
  }
  const cls = ['dsh-swarm-btn', `dsh-swarm-btn--${variant}`, `dsh-swarm-btn--${size}`, className]
    .filter(Boolean)
    .join(' ')
  return (
    <button ref={ref} type={type} className={cls} {...rest}>
      {icon !== undefined && <span className="dsh-swarm-btn__icon">{icon}</span>}
      {children}
    </button>
  )
})

export interface SwitchProps {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  disabled?: boolean
  title?: string
  className?: string
  autoFocus?: boolean
  describedBy?: string
}

export function Switch({
  checked,
  onChange,
  label,
  disabled,
  title,
  className,
  autoFocus,
  describedBy,
}: SwitchProps) {
  if (isRenderable(DshPrimitives.Switch)) {
    const DshSwitch = DshPrimitives.Switch as unknown as ComponentType<SwitchProps>
    return (
      <DshSwitch
        checked={checked}
        onChange={onChange}
        label={label}
        disabled={disabled}
        title={title}
        className={className}
        autoFocus={autoFocus}
        describedBy={describedBy}
      />
    )
  }
  const cls = ['dsh-swarm-switch', checked ? 'dsh-swarm-switch--on' : '', className].filter(Boolean).join(' ')
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={describedBy}
      disabled={disabled}
      title={title}
      autoFocus={autoFocus}
      className={cls}
      onClick={() => {
        if (!disabled) onChange(!checked)
      }}
    >
      <span className="dsh-swarm-switch__thumb" />
    </button>
  )
}

export interface CheckboxProps {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  disabled?: boolean
  title?: string
  className?: string
  indeterminate?: boolean
}

export function Checkbox({
  checked,
  onChange,
  label,
  disabled,
  title,
  className,
  indeterminate,
}: CheckboxProps) {
  if (isRenderable(DshPrimitives.Checkbox)) {
    const DshCheckbox = DshPrimitives.Checkbox as unknown as ComponentType<CheckboxProps>
    return (
      <DshCheckbox
        checked={checked}
        onChange={onChange}
        label={label}
        disabled={disabled}
        title={title}
        className={className}
        indeterminate={indeterminate}
      />
    )
  }
  const cls = ['dsh-swarm-checkbox', className].filter(Boolean).join(' ')
  return (
    <label className={cls} title={title}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => {
          onChange(event.target.checked)
        }}
      />
      <span>{label}</span>
    </label>
  )
}

export interface SegmentedControlOption<Value extends string> {
  value: Value
  label: string
  disabled?: boolean
  title?: string
}

export interface SegmentedControlProps<Value extends string> {
  id: string
  value: Value
  options: readonly SegmentedControlOption<Value>[]
  onChange: (next: Value) => void
  label: string
  disabled?: boolean
  className?: string
}

export function SegmentedControl<Value extends string>({
  id,
  value,
  options,
  onChange,
  label,
  disabled,
  className,
}: SegmentedControlProps<Value>) {
  if (isRenderable(DshPrimitives.SegmentedControl)) {
    const DshSegmented = DshPrimitives.SegmentedControl as unknown as ComponentType<SegmentedControlProps<Value>>
    return (
      <DshSegmented
        id={id}
        value={value}
        options={options}
        onChange={onChange}
        label={label}
        disabled={disabled}
        className={className}
      />
    )
  }
  const cls = ['dsh-swarm-segmented', className].filter(Boolean).join(' ')
  return (
    <div id={id} role="tablist" aria-label={label} className={cls}>
      {options.map((option) => {
        const selected = option.value === value
        return (
          <button
            key={option.value}
            id={`${id}-${option.value}`}
            type="button"
            role="tab"
            aria-selected={selected}
            disabled={disabled || option.disabled}
            title={option.title}
            className={selected ? 'dsh-swarm-segmented__btn dsh-swarm-segmented__btn--active' : 'dsh-swarm-segmented__btn'}
            onClick={() => {
              if (!selected && !disabled && !option.disabled) onChange(option.value)
            }}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

export type TagTone = 'outline' | 'solid' | 'neutral' | 'quiet' | 'success' | 'info' | 'warning' | 'danger'

export interface TagProps {
  tone?: TagTone
  className?: string
  children?: ReactNode
}

export function Tag({ tone = 'outline', className, children }: TagProps) {
  if (isRenderable(DshPrimitives.Tag)) {
    const DshTag = DshPrimitives.Tag as unknown as ComponentType<TagProps>
    return (
      <DshTag tone={tone} className={className}>
        {children}
      </DshTag>
    )
  }
  const cls = ['dsh-swarm-tag', `dsh-swarm-tag--${tone}`, className].filter(Boolean).join(' ')
  return <span className={cls}>{children}</span>
}

export interface PillProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  active?: boolean
}

export function Pill({ active, className, children, onClick, type = 'button', ...rest }: PillProps) {
  if (isRenderable(DshPrimitives.Pill)) {
    const DshPill = DshPrimitives.Pill as unknown as ComponentType<PillProps>
    return (
      <DshPill active={active} className={className} onClick={onClick} type={type} {...rest}>
        {children}
      </DshPill>
    )
  }
  const cls = ['dsh-swarm-pill', active ? 'dsh-swarm-pill--active' : '', className].filter(Boolean).join(' ')
  if (onClick === undefined) {
    return <span className={cls}>{children}</span>
  }
  return (
    <button type={type} className={cls} onClick={onClick} {...rest}>
      {children}
    </button>
  )
}

export type StateDotState = 'done' | 'warning' | 'ongoing' | 'error' | 'idle'

export interface StateDotProps {
  state: StateDotState
  size?: number
  className?: string
}

export function StateDot({ state, size, className }: StateDotProps) {
  if (isRenderable(DshPrimitives.StateDot)) {
    const DshDot = DshPrimitives.StateDot as unknown as ComponentType<StateDotProps>
    return <DshDot state={state} size={size} className={className} />
  }
  const px = size ?? (state === 'ongoing' ? 12 : 8)
  const cls = ['dsh-swarm-dot', `dsh-swarm-dot--${state}`, className].filter(Boolean).join(' ')
  return <span aria-hidden="true" className={cls} style={{ width: px, height: px }} />
}

export interface ModalProps {
  open: boolean
  onClose: () => void
  title: string
  closeLabel?: string
  description?: string
  children?: ReactNode
  footer?: ReactNode
  className?: string
}

export function Modal({
  open,
  onClose,
  title,
  closeLabel = 'Close',
  description,
  children,
  footer,
  className,
}: ModalProps) {
  if (!open) return null
  if (isRenderable(DshPrimitives.Modal)) {
    const DshModal = DshPrimitives.Modal as unknown as ComponentType<ModalProps & { closeLabel: string }>
    return (
      <DshModal
        open={open}
        onClose={onClose}
        title={title}
        closeLabel={closeLabel}
        description={description}
        footer={footer}
        className={className}
      >
        {children}
      </DshModal>
    )
  }
  const cls = ['dsh-swarm-modal', className].filter(Boolean).join(' ')
  return (
    <div
      className="dsh-swarm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className={cls}>
        <div className="dsh-swarm-modal__header">
          <div>
            <h3 className="dsh-swarm-modal__title">{title}</h3>
            {description !== undefined && <p className="dsh-swarm-modal__desc">{description}</p>}
          </div>
          <button type="button" className="dsh-swarm-modal__close" aria-label={closeLabel} onClick={onClose}>
            ×
          </button>
        </div>
        <div className="dsh-swarm-modal__body">{children}</div>
        {footer !== undefined && <div className="dsh-swarm-modal__footer">{footer}</div>}
      </div>
    </div>
  )
}

export interface ToastProps {
  text: string
  tone?: 'success'
  holdMs?: number
  onDone: () => void
}

export function Toast({ text, tone, holdMs, onDone }: ToastProps) {
  if (isRenderable(DshPrimitives.Toast)) {
    const DshToast = DshPrimitives.Toast as unknown as ComponentType<ToastProps>
    return <DshToast text={text} tone={tone} holdMs={holdMs} onDone={onDone} />
  }
  const cls = ['dsh-swarm-toast', tone === 'success' ? 'dsh-swarm-toast--success' : ''].filter(Boolean).join(' ')
  return (
    <div role="status" className={cls}>
      <span>{text}</span>
      <button type="button" className="dsh-swarm-toast__close" aria-label="Dismiss" onClick={onDone}>
        ×
      </button>
    </div>
  )
}

export interface MarkdownTextProps {
  readonly text: string
  readonly streaming?: boolean
  readonly variant?: 'body' | 'compact'
  readonly className?: string
}

const DEFAULT_MARKDOWN_LABELS = {
  code: {
    copyLabel: 'Copy',
    copiedLabel: 'Copied',
  },
  footnotes: 'Footnotes',
}

export function MarkdownText({
  text,
  streaming = false,
  variant = 'compact',
  className,
}: MarkdownTextProps) {
  const DshMarkdown = (DshPrimitives as Record<string, unknown>).MarkdownText
  if (isRenderable(DshMarkdown)) {
    const Comp = DshMarkdown as ComponentType<{
      text: string
      streaming?: boolean
      labels: typeof DEFAULT_MARKDOWN_LABELS
      variant?: 'body' | 'compact'
    }>
    return (
      <div className={className}>
        <Comp text={text} streaming={streaming} labels={DEFAULT_MARKDOWN_LABELS} variant={variant} />
      </div>
    )
  }
  const cls = ['dsh-swarm-markdown', className].filter(Boolean).join(' ')
  return <div className={cls}>{text}</div>
}

export interface DiffHunk {
  readonly path: string
  readonly oldText: string | null
  readonly newText: string
}

export interface DiffBlockProps {
  readonly diffs?: readonly DiffHunk[]
  readonly unifiedDiff?: string
  readonly title?: string
  readonly maxLines?: number
  readonly className?: string
}

const DEFAULT_DIFF_LABELS = {
  copy: 'Copy',
  copied: 'Copied',
  collapseAria: 'Collapse diff',
  expandAria: (hidden: number) => `Show ${hidden} hidden lines`,
  collapse: 'Collapse',
  expand: (hidden: number) => `Show ${hidden} more lines`,
}

export function DiffBlock({
  diffs,
  unifiedDiff,
  title,
  maxLines,
  className,
}: DiffBlockProps) {
  const [copied, setCopied] = useState(false)
  const DshDiffBlock = (DshPrimitives as Record<string, unknown>).DiffBlock

  if (diffs !== undefined && diffs.length > 0 && isRenderable(DshDiffBlock)) {
    const Comp = DshDiffBlock as ComponentType<{
      diffs: DiffHunk[]
      labels: typeof DEFAULT_DIFF_LABELS
      maxLines?: number
      className?: string
    }>
    return (
      <Comp
        diffs={[...diffs]}
        labels={DEFAULT_DIFF_LABELS}
        maxLines={maxLines}
        className={className}
      />
    )
  }

  const rawText =
    unifiedDiff ??
    (diffs !== undefined
      ? diffs
          .map((d) => `--- ${d.path}\n${d.oldText !== null ? `- ${d.oldText}\n` : ''}+ ${d.newText}`)
          .join('\n')
      : '')

  if (rawText.trim() === '') return null

  const lines = rawText.split('\n')
  const cls = ['dsh-swarm-diff', className].filter(Boolean).join(' ')

  return (
    <div className={cls}>
      <div className="dsh-swarm-diff__header">
        <span className="dsh-swarm-diff__title">{title ?? 'Diff'}</span>
        <button
          type="button"
          className="dsh-swarm-diff__copy"
          onClick={() => {
            if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
              void navigator.clipboard.writeText(rawText)
            }
            setCopied(true)
            setTimeout(() => {
              setCopied(false)
            }, 1500)
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="dsh-swarm-diff__pre">
        {lines.map((line, index) => {
          const lineCls =
            line.startsWith('+++') || line.startsWith('---')
              ? 'dsh-swarm-diff__line dsh-swarm-diff__line--meta'
              : line.startsWith('@@')
                ? 'dsh-swarm-diff__line dsh-swarm-diff__line--hunk'
                : line.startsWith('+')
                  ? 'dsh-swarm-diff__line dsh-swarm-diff__line--add'
                  : line.startsWith('-')
                    ? 'dsh-swarm-diff__line dsh-swarm-diff__line--del'
                    : 'dsh-swarm-diff__line'
          return (
            <span key={index} className={lineCls}>
              {line}
              {'\n'}
            </span>
          )
        })}
      </pre>
    </div>
  )
}
