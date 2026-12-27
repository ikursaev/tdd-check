// Which changes the model judges.
import { isMechanicalEdit } from './mechanical.js'
import { countAdded } from './new-tests.js'

/** Whether the model judges a change. With `fastPath`, one that adds a single test passes without it. */
export const needsModel = ({ fastPath }, path, before, after) =>
  !isMechanicalEdit(path, before ?? '', after) && !(fastPath && countAdded(path, before, after) === 1)
