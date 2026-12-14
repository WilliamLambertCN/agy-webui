const toolDisplayNames = new Map([
  ['read_file', 'read'],
  ['run_command', 'run'],
  ['write_file', 'write'],
  ['edit_file', 'edit'],
  ['view_file', 'view'],
  ['delete_file', 'delete'],
  ['replace_file_content', 'replace'],
  ['multi_replace_file_content', 'multi_replace'],
  ['view_file_outline', 'outline'],
  ['view_code_item', 'view_code'],
  ['list_dir', 'list'],
  ['find_by_name', 'find'],
  ['grep_search', 'grep'],
]);

export function formatToolDisplayName(name: string): string {
  return toolDisplayNames.get(name) ?? name;
}
