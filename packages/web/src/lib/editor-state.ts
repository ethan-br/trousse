export function initialSkillEnabled(machineEnabled?: boolean, inheritedEnabled?: boolean): boolean {
  return machineEnabled ?? inheritedEnabled ?? true;
}
