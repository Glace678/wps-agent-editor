import { TooltipProvider } from '@/components/ui/tooltip'
import { TopBar } from './TopBar'
import { ResizableThreeColumnLayout } from './resize/ResizableThreeColumnLayout'
import { BottomPanel } from './BottomPanel'
import {
  AgentAssistantModule,
  DocumentEditorModule,
  FileManagerModule,
} from './modules'

export function AppLayout() {
  return (
    <TooltipProvider delayDuration={350}>
      <div className="flex h-screen flex-col">
        <TopBar />
        <ResizableThreeColumnLayout
          left={({ collapseLeft }) => <FileManagerModule onCollapse={collapseLeft} />}
          center={(
            <>
              <DocumentEditorModule />
              <BottomPanel />
            </>
          )}
          right={({ collapseRight }) => <AgentAssistantModule onCollapse={collapseRight} />}
        />
      </div>
    </TooltipProvider>
  )
}
