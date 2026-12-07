import {
  Service,
  PlatformAccessory,
  CharacteristicValue,
} from 'homebridge';
import { NoLongerEvilPlatform } from './platform';
import { ThermostatApiClient, ThermostatState } from './api';

type RangeThreshold = 'low' | 'high';

interface RangeEdit {
  low?: number;
  high?: number;
  lastThreshold: RangeThreshold;
}

export class NestThermostatAccessory {
  private readonly thermostatService: Service;
  private readonly humidityService: Service;
  private scheduleSwitch?: Service;
  private fanService?: Service;

  private state: ThermostatState;
  private readonly pollInterval: number;
  private pollTimer?: NodeJS.Timeout;
  private readonly apiClient: ThermostatApiClient;
  private smartScheduleEnabled = true;

  private pendingRangeEdit?: RangeEdit & { done: Promise<void> };
  private rangeWriteTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly platform: NoLongerEvilPlatform,
    private readonly accessory: PlatformAccessory,
    initialState: ThermostatState,
    apiClient: ThermostatApiClient,
  ) {
    this.apiClient = apiClient;
    this.state = initialState;
    this.pollInterval = this.platform.config.pollInterval || 30;

    // Set accessory information
    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Nest')
      .setCharacteristic(this.platform.Characteristic.Model, 'Thermostat')
      .setCharacteristic(this.platform.Characteristic.SerialNumber, this.state.serial);

    // Get or create thermostat service
    this.thermostatService = this.accessory.getService(this.platform.Service.Thermostat)
      || this.accessory.addService(this.platform.Service.Thermostat);

    this.thermostatService.setCharacteristic(
      this.platform.Characteristic.Name,
      this.state.name,
    );

    // Current Heating/Cooling State
    this.thermostatService.getCharacteristic(this.platform.Characteristic.CurrentHeatingCoolingState)
      .onGet(this.getCurrentHeatingCoolingState.bind(this));

    // Target Heating/Cooling State
    this.thermostatService.getCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState)
      .onGet(this.getTargetHeatingCoolingState.bind(this))
      .onSet(this.setTargetHeatingCoolingState.bind(this));

    // Current Temperature
    this.thermostatService.getCharacteristic(this.platform.Characteristic.CurrentTemperature)
      .onGet(this.getCurrentTemperature.bind(this));

    // Target Temperature
    this.thermostatService.getCharacteristic(this.platform.Characteristic.TargetTemperature)
      .setProps({
        minValue: 10,
        maxValue: 32,
        minStep: 0.5,
      })
      .onGet(this.getTargetTemperature.bind(this))
      .onSet(this.setTargetTemperature.bind(this));

    // Cooling Threshold Temperature (for auto mode)
    this.thermostatService.getCharacteristic(this.platform.Characteristic.CoolingThresholdTemperature)
      .setProps({
        minValue: 10,
        maxValue: 32,
        minStep: 0.5,
      })
      .onGet(this.getCoolingThresholdTemperature.bind(this))
      .onSet(this.setCoolingThresholdTemperature.bind(this));

    // Heating Threshold Temperature (for auto mode)
    this.thermostatService.getCharacteristic(this.platform.Characteristic.HeatingThresholdTemperature)
      .setProps({
        minValue: 10,
        maxValue: 32,
        minStep: 0.5,
      })
      .onGet(this.getHeatingThresholdTemperature.bind(this))
      .onSet(this.setHeatingThresholdTemperature.bind(this));

    // Temperature Display Units
    this.thermostatService.getCharacteristic(this.platform.Characteristic.TemperatureDisplayUnits)
      .onGet(() => this.platform.Characteristic.TemperatureDisplayUnits.CELSIUS)
      .onSet(() => { /* Read-only, ignore */ });

    // Humidity sensor service
    this.humidityService = this.accessory.getService(this.platform.Service.HumiditySensor)
      || this.accessory.addService(this.platform.Service.HumiditySensor);

    this.humidityService.setCharacteristic(
      this.platform.Characteristic.Name,
      `${this.state.name} Humidity`,
    );

    this.humidityService.getCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity)
      .onGet(this.getCurrentHumidity.bind(this));

    // Smart Schedule switch
    if (this.platform.config.enableScheduleSwitch !== false) {
      this.setupScheduleSwitch();
    }

    this.setupFanService();

    // Start polling for updates
    this.startPolling();
  }

  private setupFanService(): void {
    const existingFanService = this.accessory.getServiceById(
      this.platform.Service.Fanv2,
      'fan',
    );

    if (!this.state.hasFan || !this.apiClient.supportsFanControl) {
      if (existingFanService) {
        this.accessory.removeService(existingFanService);
      }
      return;
    }

    this.fanService = existingFanService
      || this.accessory.addService(this.platform.Service.Fanv2, `${this.state.name} Fan`, 'fan');

    this.fanService.setCharacteristic(
      this.platform.Characteristic.Name,
      `${this.state.name} Fan`,
    );

    this.fanService.getCharacteristic(this.platform.Characteristic.Active)
      .onGet(this.getFanActive.bind(this))
      .onSet(this.setFanActive.bind(this));

    this.fanService.getCharacteristic(this.platform.Characteristic.CurrentFanState)
      .onGet(this.getCurrentFanState.bind(this));
  }

  private setupScheduleSwitch(): void {
    if (this.accessory.context.smartScheduleEnabled !== undefined) {
      this.smartScheduleEnabled = this.accessory.context.smartScheduleEnabled;
    }

    this.scheduleSwitch = this.accessory.getService('Smart Schedule')
      || this.accessory.addService(this.platform.Service.Switch, 'Smart Schedule', 'smart-schedule');

    this.scheduleSwitch.setCharacteristic(
      this.platform.Characteristic.Name,
      `${this.state.name} Learning Mode`,
    );

    this.scheduleSwitch.getCharacteristic(this.platform.Characteristic.On)
      .onGet(() => this.smartScheduleEnabled)
      .onSet(this.setSmartSchedule.bind(this));

    // On first load, check if schedule has entries to determine initial state
    this.initScheduleState();
  }

  private async initScheduleState(): Promise<void> {
    try {
      const schedule = await this.apiClient.getSchedule(this.state.deviceId);
      if (schedule) {
        const hasEntries = Object.keys(schedule.days).length > 0;
        this.smartScheduleEnabled = hasEntries || (this.accessory.context.smartScheduleEnabled ?? false);
        this.accessory.context.smartScheduleEnabled = this.smartScheduleEnabled;
        this.scheduleSwitch?.updateCharacteristic(
          this.platform.Characteristic.On,
          this.smartScheduleEnabled,
        );
      }
    } catch (error) {
      this.platform.log.debug('Could not fetch initial schedule state:', error);
    }
  }

  private async setSmartSchedule(value: CharacteristicValue): Promise<void> {
    const enable = value as boolean;
    this.platform.log.info(`${enable ? 'Enabling' : 'Disabling'} Smart Schedule (learning mode) for ${this.state.name}`);

    try {
      if (this.apiClient.supportsLearningMode) {
        await this.apiClient.setLearningMode(this.state.deviceId, enable);
        this.platform.log.info(`Learning mode ${enable ? 'enabled' : 'disabled'} for ${this.state.name}`);
      } else {
        this.platform.log.info(`Smart Schedule ${enable ? 'enabled' : 'disabled'} for ${this.state.name} (learning mode not supported on hosted API)`);
      }

      this.smartScheduleEnabled = enable;
      this.accessory.context.smartScheduleEnabled = enable;
    } catch (error) {
      this.platform.log.error('Failed to toggle Smart Schedule:', error);
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
  }

  private startPolling(): void {
    this.pollTimer = setInterval(async () => {
      await this.refreshState();
    }, this.pollInterval * 1000);
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  async refreshState(): Promise<void> {
    const newState = await this.apiClient.getThermostatState(this.state.deviceId);
    if (newState) {
      this.state = newState;
      this.updateCharacteristics();
    }

  }

  private updateCharacteristics(): void {
    this.thermostatService.updateCharacteristic(
      this.platform.Characteristic.CurrentHeatingCoolingState,
      this.mapHvacStateToHomeKit(this.state.hvacState),
    );

    this.thermostatService.updateCharacteristic(
      this.platform.Characteristic.TargetHeatingCoolingState,
      this.mapHvacModeToHomeKit(this.state.hvacMode),
    );

    this.thermostatService.updateCharacteristic(
      this.platform.Characteristic.CurrentTemperature,
      this.state.currentTemperature,
    );

    this.thermostatService.updateCharacteristic(
      this.platform.Characteristic.TargetTemperature,
      this.state.targetTemperature,
    );

    this.thermostatService.updateCharacteristic(
      this.platform.Characteristic.CoolingThresholdTemperature,
      this.state.targetTemperatureHigh,
    );

    this.thermostatService.updateCharacteristic(
      this.platform.Characteristic.HeatingThresholdTemperature,
      this.state.targetTemperatureLow,
    );

    this.humidityService.updateCharacteristic(
      this.platform.Characteristic.CurrentRelativeHumidity,
      this.state.humidity,
    );

    this.fanService?.updateCharacteristic(
      this.platform.Characteristic.Active,
      this.getFanActive(),
    );

    this.fanService?.updateCharacteristic(
      this.platform.Characteristic.CurrentFanState,
      this.getCurrentFanState(),
    );
  }

  private mapHvacStateToHomeKit(state: ThermostatState['hvacState']): CharacteristicValue {
    switch (state) {
      case 'heating':
        return this.platform.Characteristic.CurrentHeatingCoolingState.HEAT;
      case 'cooling':
        return this.platform.Characteristic.CurrentHeatingCoolingState.COOL;
      case 'off':
      default:
        return this.platform.Characteristic.CurrentHeatingCoolingState.OFF;
    }
  }

  private mapHvacModeToHomeKit(mode: ThermostatState['hvacMode']): CharacteristicValue {
    switch (mode) {
      case 'heat':
        return this.platform.Characteristic.TargetHeatingCoolingState.HEAT;
      case 'cool':
        return this.platform.Characteristic.TargetHeatingCoolingState.COOL;
      case 'heat-cool':
        return this.platform.Characteristic.TargetHeatingCoolingState.AUTO;
      case 'off':
      default:
        return this.platform.Characteristic.TargetHeatingCoolingState.OFF;
    }
  }

  private mapHomeKitToHvacMode(value: CharacteristicValue): 'off' | 'heat' | 'cool' | 'heat-cool' {
    switch (value) {
      case this.platform.Characteristic.TargetHeatingCoolingState.HEAT:
        return 'heat';
      case this.platform.Characteristic.TargetHeatingCoolingState.COOL:
        return 'cool';
      case this.platform.Characteristic.TargetHeatingCoolingState.AUTO:
        return 'heat-cool';
      case this.platform.Characteristic.TargetHeatingCoolingState.OFF:
      default:
        return 'off';
    }
  }

  // Characteristic handlers
  getCurrentHeatingCoolingState(): CharacteristicValue {
    return this.mapHvacStateToHomeKit(this.state.hvacState);
  }

  getTargetHeatingCoolingState(): CharacteristicValue {
    return this.mapHvacModeToHomeKit(this.state.hvacMode);
  }

  async setTargetHeatingCoolingState(value: CharacteristicValue): Promise<void> {
    const mode = this.mapHomeKitToHvacMode(value);
    this.platform.log.info(`Setting ${this.state.name} mode to ${mode}`);

    try {
      await this.apiClient.setMode(this.state.deviceId, mode);
      this.state.hvacMode = mode;
    } catch (error) {
      this.platform.log.error('Failed to set mode:', error);
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
  }

  getCurrentTemperature(): CharacteristicValue {
    return this.state.currentTemperature;
  }

  getTargetTemperature(): CharacteristicValue {
    return this.state.targetTemperature;
  }

  async setTargetTemperature(value: CharacteristicValue): Promise<void> {
    const temperature = value as number;
    this.platform.log.info(`Setting ${this.state.name} target temperature to ${temperature}°C`);

    try {
      // Determine mode based on current HVAC mode
      const mode = this.state.hvacMode === 'cool' ? 'cool' : 'heat';
      await this.apiClient.setTemperature(this.state.deviceId, temperature, mode);
      this.state.targetTemperature = temperature;
    } catch (error) {
      this.platform.log.error('Failed to set temperature:', error);
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
  }

  getCoolingThresholdTemperature(): CharacteristicValue {
    return this.state.targetTemperatureHigh;
  }

  async setCoolingThresholdTemperature(value: CharacteristicValue): Promise<void> {
    return this.queueRangeEdit('high', value as number);
  }

  getHeatingThresholdTemperature(): CharacteristicValue {
    return this.state.targetTemperatureLow;
  }

  async setHeatingThresholdTemperature(value: CharacteristicValue): Promise<void> {
    return this.queueRangeEdit('low', value as number);
  }

  queueRangeEdit(threshold: RangeThreshold, value: number): Promise<void> {
    if (this.pendingRangeEdit) {
      this.pendingRangeEdit[threshold] = value;
      this.pendingRangeEdit.lastThreshold = threshold;
      return this.pendingRangeEdit.done;
    }

    const edit: RangeEdit = {
      [threshold]: value,
      lastThreshold: threshold,
    };

    const batchWindow = new Promise<void>(resolve => setTimeout(resolve, 50));
    const done = Promise.all([this.rangeWriteTail, batchWindow]).then(() => {
      this.pendingRangeEdit = undefined;
      return this.applyRangeEdit(edit);
    });

    this.pendingRangeEdit = Object.assign(edit, { done });
    this.rangeWriteTail = done.catch(() => {});
    return done;
  }

  private async applyRangeEdit(edit: RangeEdit): Promise<void> {
    const currentLow = this.state.targetTemperatureLow;
    const currentHigh = this.state.targetTemperatureHigh;
    let low = edit.low ?? currentLow;
    let high = edit.high ?? currentHigh;

    if (low === currentLow && high == currentHigh) {
      return;
    }

    if (low >= high) {
      if (edit.lastThreshold === 'high') {
        low = high - 1.5;
      } else {
        high = low + 1.5;
      }
    }

    try {
      await this.apiClient.setTemperatureRange(this.state.deviceId, low, high);
      this.state.targetTemperatureLow = low;
      this.state.targetTemperatureHigh = high;
    } catch (error) {
      this.platform.log.error('Failed to set temperature range: ', error);
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
  }

  getCurrentHumidity(): CharacteristicValue {
    return this.state.humidity;
  }

  getFanActive(): CharacteristicValue {
    return this.state.fanActive
      ? this.platform.Characteristic.Active.ACTIVE
      : this.platform.Characteristic.Active.INACTIVE;
  }

  getCurrentFanState(): CharacteristicValue {
    return this.state.fanRunning
      ? this.platform.Characteristic.CurrentFanState.BLOWING_AIR
      : this.platform.Characteristic.CurrentFanState.INACTIVE;
  }

  async setFanActive(value: CharacteristicValue): Promise<void> {
    const active = value === this.platform.Characteristic.Active.ACTIVE;
    this.platform.log.info(`Setting ${this.state.name} fan to ${active ? 'on' : 'auto'}`);

    try {
      await this.apiClient.setFanActive(this.state.deviceId, active);
      this.state.fanActive = active;
    } catch (error) {
      this.platform.log.error('Failed to set fan mode:', error);
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
  }
}
