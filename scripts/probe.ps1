# Static machine profile for the performance monitor: CPU model, memory, GPU
# adapters, OS identity, and which native sampling tools exist.
#
# Kept to one JSON object on stdout so the Node half parses one document. Every
# query is independent and optional: a missing WMI provider drops that field
# instead of failing the whole probe.
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Get-First($value) {
  if ($null -eq $value) { return $null }
  $items = @($value)
  if ($items.Count -eq 0) { return $null }
  return $items[0]
}

function To-Long($value) {
  if ($null -eq $value) { return $null }
  try { return [int64]$value } catch { return $null }
}

function To-Text($value) {
  if ($null -eq $value) { return '' }
  return [string]$value
}

try {
  $cpu = Get-First (Get-CimInstance -ClassName Win32_Processor)
  $os = Get-First (Get-CimInstance -ClassName Win32_OperatingSystem)
  $cs = Get-First (Get-CimInstance -ClassName Win32_ComputerSystem)

  $gpus = @()
  foreach ($gpu in @(Get-CimInstance -ClassName Win32_VideoController)) {
    $gpus += [ordered]@{
      name = To-Text $gpu.Name
      driverVersion = To-Text $gpu.DriverVersion
      videoProcessor = To-Text $gpu.VideoProcessor
      adapterRamBytes = To-Long $gpu.AdapterRAM
      videoMode = To-Text $gpu.VideoModeDescription
      status = To-Text $gpu.Status
    }
  }

  $disks = @()
  foreach ($disk in @(Get-CimInstance -ClassName Win32_DiskDrive)) {
    $disks += [ordered]@{
      model = To-Text $disk.Model
      mediaType = To-Text $disk.MediaType
      sizeBytes = To-Long $disk.Size
    }
  }

  $uptimeMs = $null
  if ($null -ne $os -and $null -ne $os.LastBootUpTime) {
    try { $uptimeMs = [int64]((Get-Date) - $os.LastBootUpTime).TotalMilliseconds } catch { $uptimeMs = $null }
  }

  $logicalProcessors = $null
  if ($null -ne $cpu) { $logicalProcessors = To-Long $cpu.NumberOfLogicalProcessors }
  if ($null -eq $logicalProcessors) { $logicalProcessors = [Environment]::ProcessorCount }

  $result = [ordered]@{
    ok = $true
    error = $null
    machine = To-Text $cs.Name
    os = [ordered]@{
      caption = To-Text $os.Caption
      version = To-Text $os.Version
      build = To-Text $os.BuildNumber
      arch = To-Text $os.OSArchitecture
      uptimeMs = $uptimeMs
    }
    cpu = [ordered]@{
      name = if ($null -ne $cpu) { To-Text $cpu.Name } else { '' }
      manufacturer = if ($null -ne $cpu) { To-Text $cpu.Manufacturer } else { '' }
      cores = if ($null -ne $cpu) { To-Long $cpu.NumberOfCores } else { $null }
      logicalProcessors = $logicalProcessors
      maxClockMhz = if ($null -ne $cpu) { To-Long $cpu.MaxClockSpeed } else { $null }
      currentClockMhz = if ($null -ne $cpu) { To-Long $cpu.CurrentClockSpeed } else { $null }
      l2CacheKb = if ($null -ne $cpu) { To-Long $cpu.L2CacheSize } else { $null }
      l3CacheKb = if ($null -ne $cpu) { To-Long $cpu.L3CacheSize } else { $null }
    }
    memory = [ordered]@{
      totalBytes = if ($null -ne $cs) { To-Long $cs.TotalPhysicalMemory } else { $null }
    }
    gpus = $gpus
    disks = $disks
    capabilities = [ordered]@{
      typeperf = ($null -ne (Get-Command typeperf -ErrorAction SilentlyContinue))
      powershell = $PSVersionTable.PSVersion.ToString()
      processCount = @(Get-Process).Count
    }
  }

  Write-Output ($result | ConvertTo-Json -Depth 6 -Compress)
} catch {
  $failure = [ordered]@{
    ok = $false
    error = $_.Exception.Message
  }
  Write-Output ($failure | ConvertTo-Json -Depth 3 -Compress)
}
