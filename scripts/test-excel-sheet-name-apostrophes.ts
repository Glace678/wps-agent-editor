import { runUniqueSheetNameTests } from '../src/lightweight-office/utils/__tests__/xlsx-coordinates.test'

runUniqueSheetNameTests()
  .then(() => {
    console.log('Excel sheet name apostrophe tests passed')
  })
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
