/**
 * 跨平台窗口枚举脚本源码（内联常量，避免打包后资源路径问题）。
 * 两个平台的脚本必须输出同一种紧凑 JSON：
 *   [{"app":"Safari","x":0,"y":25,"w":1440,"h":875}]
 * 坐标为脚本原生坐标系（mac=AX points≡DIP；win=UIAutomation 物理或虚拟化像素）。
 * 脚本内部自带 try/catch，异常时输出 []。
 */

/**
 * macOS：JXA（osascript -l JavaScript）。
 * 遍历 System Events 可见进程的窗口，取 position / size。
 * 必须以 JSON.stringify(list) 作为脚本最后一个表达式（osascript 会打印最后表达式的值）。
 * 需要「辅助功能(Accessibility)」权限，否则 System Events 会抛错 → 输出 []。
 */
export const MAC_LIST_WINDOWS_JXA = `
(function () {
  try {
    var se = Application('System Events')
    var procs = se.processes.whose({ visible: true })
    var list = []
    for (var i = 0; i < procs.length; i++) {
      var p = procs[i]
      var appName = ''
      try { appName = p.name() } catch (e) { appName = '' }
      var wins
      try { wins = p.windows() } catch (e) { wins = [] }
      for (var j = 0; j < wins.length; j++) {
        try {
          var w = wins[j]
          var pos = w.position()
          var size = w.size()
          list.push({
            app: appName,
            x: pos[0],
            y: pos[1],
            w: size[0],
            h: size[1]
          })
        } catch (e) { /* 单窗读取失败跳过 */ }
      }
    }
    return JSON.stringify(list)
  } catch (e) {
    return '[]'
  }
})()
`

/**
 * Windows：PowerShell + UIAutomation。
 * 枚举根元素的直接子窗口，取 BoundingRectangle 与 Name。
 * 注意：ConvertTo-Json 单元素时输出对象而非数组，故用 @(...) 强制数组包裹。
 * -Command 内联脚本不受 ExecutionPolicy 约束。
 */
export const WIN_LIST_WINDOWS_PS = `
try {
  Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes -ErrorAction Stop
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $children = $root.FindAll(
    [System.Windows.Automation.TreeScope]::Children,
    [System.Windows.Automation.Condition]::TrueCondition
  )
  $list = @()
  foreach ($el in $children) {
    try {
      $r = $el.Current.BoundingRectangle
      $name = $el.Current.Name
      $list += [pscustomobject]@{
        app = [string]$name
        x = [double]$r.X
        y = [double]$r.Y
        w = [double]$r.Width
        h = [double]$r.Height
      }
    } catch { }
  }
  @($list) | ConvertTo-Json -Compress -Depth 3
} catch {
  Write-Output '[]'
}
`
