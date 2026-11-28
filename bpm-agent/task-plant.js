// Physical forward realization of one held task command. Both hosts use this boundary.
export const controlTicks = 12;

export function createTaskPlant(plant) {
  let remaining = 0;
  return {
    get pending() { return remaining; },
    commit(command) {
      if (remaining) throw new Error('A control period is already in progress');
      const applied = plant.setActuators(command);
      remaining = controlTicks;
      return applied;
    },
    advance() {
      if (!remaining) throw new Error('No task command to execute');
      plant.step();
      remaining--;
    },
  };
}
